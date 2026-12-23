import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';
import {
  derivePaymentStatus,
  recomputeInvoicePaymentStatus,
} from '../common/utils/invoice-financials';
import {
  computeDealerWallet,
  lockDealerRow,
  paymentExcessLeft,
} from '../common/utils/dealer-wallet';

/**
 * The dealer wallet: money a dealer paid above their invoices (an
 * overpayment, or a return on a paid invoice), kept for their next purchase.
 * Using it records a DealerCreditUse against an invoice — it pays that
 * invoice but is not new money, so Liquid Cash and the dealer's outstanding
 * balance stay as they are (the overpayment already counted when received).
 */
const max0Str = (d: Prisma.Decimal) => Prisma.Decimal.max(0, d).toFixed(2);

@Injectable()
export class DealerWalletService {
  constructor(
    private prisma: PrismaService,
    private activityLogService: ActivityLogService,
  ) {}

  async getWallet(dealerId: string) {
    const dealer = await this.prisma.dealer.findUnique({
      where: { id: dealerId },
      select: { id: true, businessName: true },
    });
    if (!dealer) throw new NotFoundException('Dealer not found');
    const [wallet, uses] = await Promise.all([
      computeDealerWallet(this.prisma, dealerId),
      this.prisma.dealerCreditUse.findMany({
        where: { dealerId },
        include: { invoice: { select: { invoiceNumber: true } } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    // Payments whose extra can still pay other invoices, cheques included
    // while pending: one cheque covering several invoices.
    const sourcePayments = wallet.sources.length
      ? await this.prisma.payment.findMany({
          where: {
            invoiceId: { in: wallet.sources.map((x) => x.invoiceId) },
            NOT: { mode: 'CHEQUE', chequeStatus: 'RETURNED' },
          },
          select: {
            id: true,
            invoiceId: true,
            amount: true,
            mode: true,
            chequeStatus: true,
            chequeNumber: true,
            bankName: true,
            paymentDate: true,
            invoice: { select: { invoiceNumber: true } },
          },
          orderBy: { paymentDate: 'desc' },
        })
      : [];
    const paymentSources = (
      await Promise.all(
        sourcePayments.map(async (p) => ({
          paymentId: p.id,
          invoiceId: p.invoiceId,
          invoiceNumber: p.invoice?.invoiceNumber ?? '',
          mode: p.mode,
          chequeStatus: p.chequeStatus,
          chequeNumber: p.chequeNumber,
          bankName: p.bankName,
          paymentDate: p.paymentDate,
          amount: p.amount.toNumber(),
          left: (await paymentExcessLeft(this.prisma, wallet, p)).toNumber(),
        })),
      )
    ).filter((p) => p.left > 0);
    return {
      dealerId,
      balance: wallet.balance.toNumber(),
      available: wallet.available.toNumber(),
      pending: wallet.pending.toNumber(),
      used: wallet.used.toNumber(),
      refunded: wallet.refunded.toNumber(),
      standalone: wallet.standalone.toNumber(),
      sources: wallet.sources.map((s) => ({
        invoiceId: s.invoiceId,
        invoiceNumber: s.invoiceNumber,
        excess: s.excess.toNumber(),
        pending: s.pending.toNumber(),
      })),
      paymentSources,
      uses: uses.map((u) => ({
        id: u.id,
        sourcePaymentId: u.sourcePaymentId,
        invoiceId: u.invoiceId,
        invoiceNumber: u.invoice.invoiceNumber,
        amount: u.amount.toNumber(),
        note: u.note,
        createdAt: u.createdAt,
      })),
    };
  }

  async useCredit(
    invoiceId: string,
    amount: number,
    adminId: string,
    note?: string,
    sourcePaymentId?: string,
  ) {
    return this.prisma.$transaction(
      (tx) =>
        this.useCreditInTransaction(
          tx,
          invoiceId,
          amount,
          adminId,
          note,
          false,
          sourcePaymentId,
        ),
      TRANSACTION_OPTIONS,
    );
  }

  /** Also used by order creation, so the order and its credit commit together. */
  async useCreditInTransaction(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    rawAmount: number,
    adminId: string,
    note?: string,
    /** Order creation: use at most what the new invoice comes to (the form's estimate may differ by rounding). */
    upToDue = false,
    /**
     * Pay from this payment's extra (one cheque covering several invoices).
     * Allowed while the cheque is still pending; taken off again if it is
     * returned (see PaymentsService.updateChequeStatus).
     */
    sourcePaymentId?: string,
  ) {
    let amount = new Prisma.Decimal(rawAmount);
    if (!amount.greaterThan(0)) {
      throw new BadRequestException('Enter an amount above zero');
    }
    // Invoice first, then dealer — the same lock order as payments.
    const [invoice] = await tx.$queryRaw<
      { id: string; dealerId: string; invoiceNumber: string }[]
    >`SELECT id, "dealerId", "invoiceNumber" FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    if (!invoice) throw new NotFoundException('Invoice not found');
    await lockDealerRow(tx, invoice.dealerId);

    const wallet = await computeDealerWallet(tx, invoice.dealerId);
    const figures = wallet.invoices.get(invoiceId);
    if (!figures) throw new NotFoundException('Invoice not found');
    const due = figures.net.sub(figures.paid);
    if (upToDue && amount.greaterThan(due) && due.greaterThan(0)) {
      amount = due;
    }

    let source: {
      id: string;
      amount: Prisma.Decimal;
      chequeNumber: string | null;
      invoiceId: string | null;
      invoice: { invoiceNumber: string } | null;
    } | null = null;
    if (sourcePaymentId) {
      const payment = await tx.payment.findUnique({
        where: { id: sourcePaymentId },
        select: {
          id: true,
          dealerId: true,
          amount: true,
          mode: true,
          chequeStatus: true,
          chequeNumber: true,
          invoiceId: true,
          invoice: { select: { invoiceNumber: true } },
        },
      });
      if (!payment || payment.dealerId !== invoice.dealerId) {
        throw new NotFoundException('Payment not found');
      }
      if (payment.invoiceId === invoiceId) {
        throw new BadRequestException(
          'Choose another invoice, not the one this payment is for',
        );
      }
      if (payment.mode === 'CHEQUE' && payment.chequeStatus === 'RETURNED') {
        throw new BadRequestException(
          'This cheque was returned, so its extra cannot be used',
        );
      }
      const left = await paymentExcessLeft(tx, wallet, payment);
      if (amount.greaterThan(left)) {
        throw new BadRequestException(
          left.greaterThan(0)
            ? `Only ${left.toFixed(2)} of this payment's extra is left to use`
            : 'Nothing of this payment is left over to use',
        );
      }
      if (amount.greaterThan(wallet.balance)) {
        throw new BadRequestException(
          `The dealer's wallet has ${max0Str(wallet.balance)} in it`,
        );
      }
      source = payment;
    } else if (amount.greaterThan(wallet.available)) {
      throw new BadRequestException(
        wallet.pending.greaterThan(0) &&
          amount.lessThanOrEqualTo(wallet.balance)
          ? `Only ${wallet.available.toFixed(2)} of the wallet can be used now — ${wallet.pending.toFixed(2)} is waiting for a cheque to clear`
          : `The dealer's wallet has ${wallet.available.toFixed(2)} available`,
      );
    }

    if (amount.greaterThan(due)) {
      throw new BadRequestException(
        due.greaterThan(0)
          ? `Only ${due.toFixed(2)} is due on invoice ${invoice.invoiceNumber}`
          : `Invoice ${invoice.invoiceNumber} is already fully paid`,
      );
    }

    const use = await tx.dealerCreditUse.create({
      data: {
        dealerId: invoice.dealerId,
        invoiceId,
        amount,
        note:
          note?.trim() ||
          (source
            ? `From ${source.chequeNumber ? `cheque ${source.chequeNumber}` : 'the payment'} on invoice ${source.invoice?.invoiceNumber ?? ''}`.trim()
            : null),
        adminId,
        sourcePaymentId: source?.id ?? null,
      },
    });
    // Same rule as recomputeInvoicePaymentStatus(), from figures already read.
    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        paymentStatus: derivePaymentStatus(
          figures.paid.add(amount),
          figures.net,
        ),
      },
    });

    await this.activityLogService.log(tx, {
      adminId,
      action: 'USED_WALLET_CREDIT',
      targetId: use.id,
      details: source
        ? `Used ${amount.toString()} of the extra on ${source.chequeNumber ? `cheque ${source.chequeNumber}` : 'a payment'} (invoice ${source.invoice?.invoiceNumber ?? ''}) for invoice ${invoice.invoiceNumber}`
        : `Used ${amount.toString()} of wallet credit on invoice ${invoice.invoiceNumber} (${wallet.available.sub(amount).toString()} left)`,
    });
    return use;
  }

  /** Puts the credit back in the wallet; the invoice owes that amount again. */
  async removeUse(id: string, adminId: string) {
    const existing = await this.prisma.dealerCreditUse.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Wallet credit not found');

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${existing.invoiceId} FOR UPDATE`;
      await lockDealerRow(tx, existing.dealerId);
      const use = await tx.dealerCreditUse.findUnique({
        where: { id },
        include: { invoice: { select: { invoiceNumber: true } } },
      });
      if (!use) throw new NotFoundException('Wallet credit not found');

      await tx.dealerCreditUse.delete({ where: { id } });
      await recomputeInvoicePaymentStatus(tx, use.invoiceId);

      await this.activityLogService.log(tx, {
        adminId,
        action: 'REMOVED_WALLET_CREDIT',
        targetId: id,
        details: `Removed ${use.amount.toString()} of wallet credit from invoice ${use.invoice.invoiceNumber} — back in the wallet`,
      });
      return { message: 'Wallet credit removed' };
    }, TRANSACTION_OPTIONS);
  }
}
