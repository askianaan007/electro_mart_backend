import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { QueryInvoiceDto } from './dto/query-invoice.dto';
import { paginate } from '../common/utils/paginate';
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

  private buildPaymentStatusWhere(
    paymentStatus?: PaymentStatus,
  ): Prisma.InvoiceWhereInput {
    if (!paymentStatus) return {};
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

    const where: Prisma.InvoiceWhereInput = {
      ...this.buildPaymentStatusWhere(query.paymentStatus),
      dealerId: query.dealerId,
      ...((query.dateFrom || query.dateTo) && {
        createdAt: businessDateRange(query.dateFrom, query.dateTo),
      }),
      ...(query.search && {
        invoiceNumber: { contains: query.search, mode: 'insensitive' },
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

  /**
   * Every invoice that still has money due, for the dealer dues report. Same
   * rule as invoiceDuesByDealer(): net total less effective payments (bounced
   * cheques excluded) less wallet credit used. Also returns the dealer
   * cheques still waiting to clear. Read only.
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
          },
        },
        order: { select: { deliveredAt: true } },
        payments: { select: { amount: true, mode: true, chequeStatus: true } },
        creditUses: { select: { amount: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const withReturns = await this.withReturnedAmounts(invoices);
    const outstanding = withReturns.flatMap((invoice) => {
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
          dealer: invoice.dealer,
          invoiceDate: invoice.createdAt,
          deliveredAt: invoice.order.deliveredAt,
          amount: invoice.netGrandTotal.toNumber(),
          paid: paid.toNumber(),
          due: due.toNumber(),
        },
      ];
    });

    // Includes cheques on fully paid invoices and advance payments.
    const cheques = await this.prisma.payment.findMany({
      where: { mode: 'CHEQUE', chequeStatus: 'PENDING' },
      include: {
        dealer: { select: { id: true, businessName: true } },
        invoice: { select: { invoiceNumber: true } },
      },
      orderBy: { chequeDate: 'asc' },
    });

    return {
      invoices: outstanding,
      pendingCheques: cheques.map((c) => ({
        paymentId: c.id,
        dealer: c.dealer,
        invoiceNumber: c.invoice?.invoiceNumber ?? null,
        chequeNumber: c.chequeNumber,
        bankName: c.bankName,
        chequeDate: c.chequeDate,
        amount: c.amount.toNumber(),
      })),
    };
  }

  async findAllForDealer(dealerId: string, query: QueryInvoiceDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.InvoiceWhereInput = {
      dealerId,
      ...this.buildPaymentStatusWhere(query.paymentStatus),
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
    const serialAnnex = await this.productUnitsService.serialAnnexForOrder(
      invoice.orderId,
    );
    return this.withComputedStatus({
      ...invoice,
      returnedAmount,
      netGrandTotal: invoice.grandTotal.sub(returnedAmount),
      serialAnnex,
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
