import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ChequeStatus,
  PaymentStatus,
  Prisma,
  ProductUnitStatus,
  Role,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import {
  CHEQUE_PENDING,
  InvoiceStatusFilter,
  QueryInvoiceDto,
} from './dto/query-invoice.dto';
import { paginate } from '../common/utils/paginate';
import { serialsMissingByOrder } from '../common/utils/serials-missing';
import {
  computeReturnedAmount,
  isEffectivePayment,
} from '../common/utils/invoice-financials';
import { resetSequenceCounter } from '../common/utils/sequence';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';
import { businessDateRange } from '../common/utils/business-date';
import { ProductUnitsService } from '../product-units/product-units.service';

const ZERO = new Prisma.Decimal(0);

@Injectable()
export class InvoicesService {
  private readonly invoiceListInclude = {
    dealer: { omit: { password: true } },
    payments: true,
    creditUses: { orderBy: { createdAt: 'asc' } },
  } satisfies Prisma.InvoiceInclude;

  private readonly invoiceDetailInclude = {
    order: { include: { items: { include: { product: true } } } },
    dealer: { omit: { password: true } },
    payments: true,
    creditUses: { orderBy: { createdAt: 'asc' } },
  } satisfies Prisma.InvoiceInclude;

  constructor(
    private prisma: PrismaService,
    private activityLogService: ActivityLogService,
    private productUnitsService: ProductUnitsService,
  ) {}

  /**
   * OVERDUE isn't a stored value — an invoice is overdue whenever it's still
   * PENDING/PARTIAL past its dueDate. Computed here rather than via a cron so
   * it's always accurate and there's no window where a passed-due invoice
   * still reads as PENDING.
   */
  private withComputedStatus<
    T extends { paymentStatus: PaymentStatus; dueDate: Date | null },
  >(invoice: T): T {
    const isPastDue =
      (invoice.paymentStatus === PaymentStatus.PENDING ||
        invoice.paymentStatus === PaymentStatus.PARTIAL) &&
      invoice.dueDate !== null &&
      invoice.dueDate < new Date();
    return isPastDue
      ? { ...invoice, paymentStatus: PaymentStatus.OVERDUE }
      : invoice;
  }

  /**
   * Attaches `returnedAmount`/`netGrandTotal` to each invoice, batched into
   * one groupBy for the whole page rather than one query per row. A return
   * lowers what's actually still owed on an invoice without rewriting its
   * original grandTotal, so this is display-only — paymentStatus is already
   * derived from the net figure server-side (see invoice-financials.ts).
   */
  private async withReturnedAmounts<
    T extends { orderId: string; grandTotal: Prisma.Decimal },
  >(
    invoices: T[],
  ): Promise<
    (T & { returnedAmount: Prisma.Decimal; netGrandTotal: Prisma.Decimal })[]
  > {
    if (invoices.length === 0) return [];
    const sums = await this.prisma.salesReturn.groupBy({
      by: ['orderId'],
      where: { orderId: { in: invoices.map((i) => i.orderId) } },
      _sum: { totalAmount: true },
    });
    const map = new Map(
      sums.map((s) => [s.orderId, s._sum.totalAmount ?? ZERO]),
    );
    return invoices.map((invoice) => {
      const returnedAmount = map.get(invoice.orderId) ?? ZERO;
      return {
        ...invoice,
        returnedAmount,
        netGrandTotal: invoice.grandTotal.sub(returnedAmount),
      };
    });
  }

  /**
   * PAID invoices still waiting on a cheque: the backend counts a pending
   * cheque as paid, but the money that has actually cleared (payments other
   * than pending cheques, plus wallet credit) is still short of the net total.
   * Mirrors displayPaymentStatus() on the frontend.
   */
  private async chequePendingInvoiceIds(dealerId?: string) {
    const candidates = await this.prisma.invoice.findMany({
      where: {
        dealerId,
        paymentStatus: PaymentStatus.PAID,
        payments: {
          some: { mode: 'CHEQUE', chequeStatus: ChequeStatus.PENDING },
        },
      },
      select: {
        id: true,
        orderId: true,
        grandTotal: true,
        payments: { select: { amount: true, mode: true, chequeStatus: true } },
        creditUses: { select: { amount: true } },
      },
    });
    const withReturns = await this.withReturnedAmounts(candidates);
    return withReturns
      .filter((invoice) => {
        const cleared = invoice.payments
          .filter(
            (p) =>
              isEffectivePayment(p) &&
              !(p.mode === 'CHEQUE' && p.chequeStatus === ChequeStatus.PENDING),
          )
          .reduce((sum, p) => sum.add(p.amount), ZERO)
          .add(invoice.creditUses.reduce((sum, u) => sum.add(u.amount), ZERO));
        return cleared.lessThan(invoice.netGrandTotal);
      })
      .map((invoice) => invoice.id);
  }

  private async buildPaymentStatusWhere(
    paymentStatus?: InvoiceStatusFilter,
    dealerId?: string,
  ): Promise<Prisma.InvoiceWhereInput> {
    if (!paymentStatus) return {};
    if (paymentStatus === CHEQUE_PENDING) {
      return { id: { in: await this.chequePendingInvoiceIds(dealerId) } };
    }
    if (paymentStatus === PaymentStatus.PAID) {
      return {
        paymentStatus,
        id: { notIn: await this.chequePendingInvoiceIds(dealerId) },
      };
    }
    const now = new Date();
    if (paymentStatus === PaymentStatus.OVERDUE) {
      return {
        paymentStatus: { in: [PaymentStatus.PENDING, PaymentStatus.PARTIAL] },
        dueDate: { lt: now },
      };
    }
    if (
      paymentStatus === PaymentStatus.PENDING ||
      paymentStatus === PaymentStatus.PARTIAL
    ) {
      return {
        paymentStatus,
        OR: [{ dueDate: null }, { dueDate: { gte: now } }],
      };
    }
    return { paymentStatus };
  }

  async findAllForAdmin(query: QueryInvoiceDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // One box searches invoice number, customer (business or owner name) and
    // the serial numbers on the invoice. Serials compare on serialKey
    // (uppercase, no spaces), the same way the units search does.
    const search = query.search?.trim();
    const serialKey = search?.replace(/\s+/g, '').toUpperCase();
    const serialMatch: Prisma.ProductUnitWhereInput = {
      serialKey: { contains: serialKey },
      status: { in: [ProductUnitStatus.ALLOCATED, ProductUnitStatus.SOLD] },
    };

    const missingOrderIds = query.missingSerials
      ? [
          ...(
            await serialsMissingByOrder(this.prisma, {
              dealerId: query.dealerId,
            })
          ).keys(),
        ]
      : null;

    const where: Prisma.InvoiceWhereInput = {
      ...(missingOrderIds && { orderId: { in: missingOrderIds } }),
      // AND keeps the status filter's own OR apart from the search OR.
      AND: [
        await this.buildPaymentStatusWhere(query.paymentStatus, query.dealerId),
      ],
      dealerId: query.dealerId,
      ...((query.dateFrom || query.dateTo) && {
        createdAt: businessDateRange(query.dateFrom, query.dateTo),
      }),
      ...(search && {
        OR: [
          { invoiceNumber: { contains: search, mode: 'insensitive' } },
          {
            dealer: { businessName: { contains: search, mode: 'insensitive' } },
          },
          { dealer: { ownerName: { contains: search, mode: 'insensitive' } } },
          ...(serialKey ? [{ order: { units: { some: serialMatch } } }] : []),
        ],
      }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where,
        include: {
          ...this.invoiceListInclude,
          order: {
            select: {
              // For the invoices PDF's delivered date column.
              deliveredAt: true,
              // The serials that matched, so the list can show why a row is there.
              ...(serialKey && {
                units: {
                  where: serialMatch,
                  select: { serialNumber: true },
                  orderBy: { serialKey: 'asc' },
                  take: 3,
                },
              }),
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);

    const withReturns = await this.withReturnedAmounts(data);
    const missing = await serialsMissingByOrder(this.prisma, {
      orderIds: data.map((invoice) => invoice.orderId),
    });
    return paginate(
      withReturns.map((invoice) => {
        const { order, ...rest } = invoice;
        return {
          ...this.withComputedStatus(rest),
          deliveredAt: order.deliveredAt,
          matchedSerials: order.units?.map((u) => u.serialNumber) ?? [],
          serialsMissing: missing.get(invoice.orderId) ?? 0,
        };
      }),
      total,
      page,
      limit,
    );
  }

  /**
   * Every invoice that still has money due, for the dealer dues report. Same
   * rule as invoiceDuesByDealer(): net total less effective payments (bounced
   * cheques excluded) less wallet credit used. Read only.
   */
  async findOutstanding() {
    const invoices = await this.prisma.invoice.findMany({
      where: { paymentStatus: { not: PaymentStatus.PAID } },
      include: {
        dealer: {
          select: {
            id: true,
            businessName: true,
            ownerName: true,
            phone: true,
            // So the dues PDF can be cut to one representative's customers.
            representatives: {
              select: { representative: { select: { id: true, name: true } } },
            },
          },
        },
        order: { select: { deliveredAt: true } },
        payments: { select: { amount: true, mode: true, chequeStatus: true } },
        creditUses: { select: { amount: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const withReturns = await this.withReturnedAmounts(invoices);
    return withReturns.flatMap((invoice) => {
      const paid = [
        ...invoice.payments.filter(isEffectivePayment),
        ...invoice.creditUses,
      ].reduce((sum, p) => sum.add(p.amount), ZERO);
      const due = invoice.netGrandTotal.sub(paid);
      if (!due.greaterThan(0)) return [];
      return [
        {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          dealer: {
            id: invoice.dealer.id,
            businessName: invoice.dealer.businessName,
            ownerName: invoice.dealer.ownerName,
            phone: invoice.dealer.phone,
            representatives: invoice.dealer.representatives.map(
              (r) => r.representative,
            ),
          },
          invoiceDate: invoice.createdAt,
          deliveredAt: invoice.order.deliveredAt,
          amount: invoice.netGrandTotal.toNumber(),
          paid: paid.toNumber(),
          due: due.toNumber(),
        },
      ];
    });
  }

  async findAllForDealer(dealerId: string, query: QueryInvoiceDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.InvoiceWhereInput = {
      dealerId,
      ...(await this.buildPaymentStatusWhere(query.paymentStatus, dealerId)),
      ...((query.dateFrom || query.dateTo) && {
        createdAt: businessDateRange(query.dateFrom, query.dateTo),
      }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where,
        include: this.invoiceListInclude,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);

    const withReturns = await this.withReturnedAmounts(data);
    return paginate(
      withReturns.map((i) => this.withComputedStatus(i)),
      total,
      page,
      limit,
    );
  }

  async findOne(id: string, requester: { role: Role; id: string }) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      include: this.invoiceDetailInclude,
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (requester.role === 'DEALER' && invoice.dealerId !== requester.id) {
      throw new ForbiddenException('You do not have access to this invoice');
    }
    const returnedAmount = await computeReturnedAmount(
      this.prisma,
      invoice.orderId,
    );
    // Invoice page 2 (Bar_code_plan.md §7.4) — dealer-safe fields only.
    const [serialAnnex, warrantyReplacements] = await Promise.all([
      this.productUnitsService.serialAnnexForOrder(invoice.orderId),
      this.productUnitsService.warrantyReplacementsForOrder(invoice.orderId),
    ]);
    return this.withComputedStatus({
      ...invoice,
      returnedAmount,
      netGrandTotal: invoice.grandTotal.sub(returnedAmount),
      serialAnnex,
      warrantyReplacements,
    });
  }

  /**
   * Realigns the invoice-number counter with what's actually in the table —
   * for after a bulk clear (e.g. clearing a dealer's data) leaves it stuck
   * high with no invoices left to justify it. Next invoice issued will be
   * one past the highest invoiceNumber still on record, or 1 if there are
   * none.
   */
  async resetInvoiceCounter(adminId: string) {
    return this.prisma.$transaction(async (tx) => {
      const invoices = await tx.invoice.findMany({
        select: { invoiceNumber: true },
      });
      const newValue = await resetSequenceCounter(
        tx,
        'invoice',
        invoices.map((i) => i.invoiceNumber),
      );

      await this.activityLogService.log(tx, {
        adminId,
        action: 'RESET_INVOICE_COUNTER',
        details: `Reset invoice counter — next invoice will be INV-${new Date().getFullYear()}-${String(newValue + 1).padStart(5, '0')}`,
      });

      return { message: 'Invoice counter reset', nextSerial: newValue + 1 };
    }, TRANSACTION_OPTIONS);
  }
}
