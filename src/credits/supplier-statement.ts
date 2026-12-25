import { NotFoundException } from '@nestjs/common';
import { ChequeStatus, PaymentMode, Prisma } from '@prisma/client';
import {
  businessDateOf,
  businessToday,
  startOfBusinessDay,
  startOfNextBusinessDay,
} from '../common/utils/business-date';

/**
 * A supplier's statement of account, read only: every movement up to the
 * statement date in one dated ledger with a running balance due, on a
 * cleared basis, plus the cheques still pending and the balance once they
 * clear. Same signs as supplierBalance(): positive means you owe them.
 *
 * Cleared basis: a pending cheque is left out of the main ledger and listed
 * after it; a bounced cheque shows as issued and then added back, so it
 * nets to nothing, as supplierBalance() already ignores it.
 */

export type StatementEntryType =
  | 'INVOICE'
  | 'TRANSPORT'
  | 'RETURN'
  | 'REPLACEMENT'
  | 'CHEQUE'
  | 'BOUNCED'
  | 'TRANSFER'
  | 'CASH'
  | 'REFUND';

export interface RawEntry {
  at: Date;
  order: number;
  reference: string;
  type: StatementEntryType;
  description: string;
  mode: string;
  quantity: number | null;
  unitPrice: number | null;
  debit: number;
  credit: number;
}

const MODE_LABEL: Record<PaymentMode, string> = {
  CASH: 'Cash',
  CHEQUE: 'Cheque',
  BANK_TRANSFER: 'Bank transfer',
};

function chequeMode(bankName: string | null) {
  return bankName ? `Cheque, ${bankName}` : 'Cheque';
}

const money = (v: Prisma.Decimal | number | null | undefined) =>
  Math.round(Number(v ?? 0) * 100) / 100;

export async function buildSupplierStatement(
  prisma: Prisma.TransactionClient,
  supplierId: string,
  query: { dateFrom?: string; dateTo?: string },
) {
  const supplier = await prisma.supplier.findUnique({
    where: { id: supplierId },
  });
  if (!supplier) throw new NotFoundException('Supplier not found');

  const statementDate = query.dateTo
    ? businessDateOf(query.dateTo)
    : businessToday();
  const until = startOfNextBusinessDay(statementDate);
  const from = query.dateFrom ? startOfBusinessDay(query.dateFrom) : null;
  const upTo = { lt: until };

  const [purchases, returns, replacements, payments, refunds] =
    await Promise.all([
      prisma.purchase.findMany({
        where: { supplierId, purchaseDate: upTo },
        include: {
          items: { include: { product: { select: { name: true } } } },
        },
        orderBy: [{ purchaseDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.purchaseReturn.findMany({
        where: { supplierId, returnDate: upTo },
        include: {
          items: { include: { product: { select: { name: true } } } },
          purchase: { select: { invoiceNumber: true } },
        },
        orderBy: [{ returnDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.purchaseReturnReplacement.findMany({
        where: { supplierId, receivedDate: upTo },
        include: {
          purchaseReturn: { select: { returnNumber: true } },
        },
        orderBy: [{ receivedDate: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.supplierPayment.findMany({
        where: { supplierId, paymentDate: upTo },
        orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
        include: { category: { select: { name: true } } },
      }),
      prisma.refund.findMany({
        where: {
          supplierId,
          party: 'SUPPLIER',
          cancelledAt: null,
          refundDate: upTo,
          NOT: { mode: 'CHEQUE', chequeStatus: 'RETURNED' },
        },
        orderBy: [{ refundDate: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

  const entries: RawEntry[] = [];
  const pending: {
    date: string;
    reference: string;
    description: string;
    mode: string;
    amount: number;
  }[] = [];
  const count = {
    invoices: purchases.length,
    returns: 0,
    replacements: 0,
    transport: 0,
    chequesPresented: 0,
    chequesBounced: 0,
    transfers: 0,
    refunds: 0,
  };

  for (const p of purchases) {
    for (const item of p.items) {
      entries.push({
        at: p.purchaseDate,
        order: 0,
        reference: p.invoiceNumber,
        type: 'INVOICE',
        description: `Purchase, ${item.product?.name ?? 'product'}`,
        mode: '',
        quantity: item.quantity,
        unitPrice: money(item.unitCost),
        debit: money(item.lineTotal),
        credit: 0,
      });
    }
    if (Number(p.transportCharges) > 0) {
      count.transport += 1;
      entries.push({
        at: p.purchaseDate,
        order: 1,
        reference: '',
        type: 'TRANSPORT',
        description: `Transport for bill ${p.invoiceNumber}`,
        mode: 'Cash',
        quantity: null,
        unitPrice: null,
        debit: 0,
        credit: money(p.transportCharges),
      });
    }
  }

  for (const r of returns) {
    count.returns += 1;
    const why = r.isCancellation
      ? `order ${r.purchase?.invoiceNumber ?? ''} cancelled`.trim()
      : r.reason;
    for (const item of r.items) {
      entries.push({
        at: r.returnDate,
        order: 2,
        reference: r.returnNumber,
        type: 'RETURN',
        description: `Return, ${item.product?.name ?? 'product'}${why ? `, ${why}` : ''}`,
        mode: '',
        quantity: -item.quantity,
        unitPrice: money(item.unitCost),
        debit: 0,
        credit: money(item.lineTotal),
      });
    }
  }

  for (const rep of replacements) {
    count.replacements += 1;
    entries.push({
      at: rep.receivedDate,
      order: 2,
      reference: rep.replacementNumber,
      type: 'REPLACEMENT',
      description: `Replacement goods for ${rep.purchaseReturn.returnNumber}`,
      mode: '',
      quantity: null,
      unitPrice: null,
      debit: money(rep.totalAmount),
      credit: 0,
    });
  }

  for (const pay of payments) {
    const amount = money(pay.amount);
    // What it was for, then the note: "Transport charge, lorry to Kalmunai".
    const note = [pay.category?.name, pay.remarks?.trim()]
      .filter(Boolean)
      .join(', ');
    if (pay.mode === PaymentMode.CHEQUE) {
      const description = note || 'Cheque issued';
      if (pay.chequeStatus === ChequeStatus.PENDING) {
        pending.push({
          date: businessDateOf(pay.paymentDate),
          reference: pay.reference ?? '',
          description,
          mode: chequeMode(pay.bankName),
          amount,
        });
        continue;
      }
      count.chequesPresented += 1;
      entries.push({
        at: pay.paymentDate,
        order: 3,
        reference: pay.reference ?? '',
        type: 'CHEQUE',
        description,
        mode: chequeMode(pay.bankName),
        quantity: null,
        unitPrice: null,
        debit: 0,
        credit: amount,
      });
      if (pay.chequeStatus === ChequeStatus.RETURNED) {
        count.chequesBounced += 1;
        const back = pay.chequeStatusUpdatedAt ?? pay.paymentDate;
        entries.push({
          at: back < until ? back : pay.paymentDate,
          order: 4,
          reference: pay.reference ?? '',
          type: 'BOUNCED',
          description: `Cheque returned${pay.reference ? ` ${pay.reference}` : ''}, added back`,
          mode: chequeMode(pay.bankName),
          quantity: null,
          unitPrice: null,
          debit: amount,
          credit: 0,
        });
      }
      continue;
    }
    count.transfers += 1;
    entries.push({
      at: pay.paymentDate,
      order: 3,
      reference: pay.reference ?? '',
      type: pay.mode === PaymentMode.CASH ? 'CASH' : 'TRANSFER',
      description:
        note || (pay.mode === PaymentMode.CASH ? 'Cash paid' : 'Bank transfer'),
      mode: MODE_LABEL[pay.mode],
      quantity: null,
      unitPrice: null,
      debit: 0,
      credit: amount,
    });
  }

  for (const ref of refunds) {
    count.refunds += 1;
    entries.push({
      at: ref.refundDate,
      order: 5,
      reference: ref.refundNumber,
      type: 'REFUND',
      description: `Refund received, ${ref.reason}`,
      mode:
        ref.mode === PaymentMode.CHEQUE
          ? chequeMode(ref.bankName)
          : MODE_LABEL[ref.mode],
      quantity: null,
      unitPrice: null,
      debit: money(ref.amount),
      credit: 0,
    });
  }

  entries.sort(
    (a, b) =>
      a.at.getTime() - b.at.getTime() ||
      a.order - b.order ||
      a.reference.localeCompare(b.reference),
  );

  // Rows before the period fold into the opening balance.
  let opening = 0;
  const shown: (Omit<RawEntry, 'at' | 'order'> & {
    date: string;
    balance: number;
  })[] = [];
  let balance = 0;
  const sums = {
    invoiced: 0,
    returns: 0,
    replacements: 0,
    transport: 0,
    chequesIssued: 0,
    chequesBounced: 0,
    transfers: 0,
    refunds: 0,
  };
  for (const entry of entries) {
    if (from && entry.at < from) {
      opening = money(opening + entry.debit - entry.credit);
      continue;
    }
    if (shown.length === 0) balance = opening;
    balance = money(balance + entry.debit - entry.credit);
    const { at, order: _order, ...rest } = entry;
    void _order;
    shown.push({ ...rest, date: businessDateOf(at), balance });
    if (entry.type === 'INVOICE') sums.invoiced += entry.debit;
    else if (entry.type === 'RETURN') sums.returns += entry.credit;
    else if (entry.type === 'REPLACEMENT') sums.replacements += entry.debit;
    else if (entry.type === 'TRANSPORT') sums.transport += entry.credit;
    else if (entry.type === 'CHEQUE') sums.chequesIssued += entry.credit;
    else if (entry.type === 'BOUNCED') sums.chequesBounced += entry.debit;
    else if (entry.type === 'REFUND') sums.refunds += entry.debit;
    else sums.transfers += entry.credit;
  }
  if (shown.length === 0) balance = opening;
  const closing = money(balance);

  pending.sort((a, b) => a.date.localeCompare(b.date));
  let running = closing;
  const pendingRows = pending.map((p) => {
    running = money(running - p.amount);
    return { ...p, balance: running };
  });
  const pendingTotal = money(pending.reduce((s, p) => s + p.amount, 0));

  // With a period, counts cover only the rows shown.
  const inPeriod = (type: StatementEntryType) =>
    from
      ? shown.filter((e) => e.type === type).length
      : entries.filter((e) => e.type === type).length;
  const invoiceCount = from
    ? new Set(shown.filter((e) => e.type === 'INVOICE').map((e) => e.reference))
        .size
    : count.invoices;
  const returnCount = from
    ? new Set(shown.filter((e) => e.type === 'RETURN').map((e) => e.reference))
        .size
    : count.returns;

  const totalDebit = money(shown.reduce((s, e) => s + e.debit, 0));
  const totalCredit = money(shown.reduce((s, e) => s + e.credit, 0));
  const paymentsCleared = money(
    sums.transport +
      sums.chequesIssued -
      sums.chequesBounced +
      sums.transfers -
      sums.refunds,
  );

  return {
    supplier: {
      id: supplier.id,
      name: supplier.name,
      contact: supplier.contact,
      phone: supplier.phone,
      email: supplier.email,
      address: supplier.address,
    },
    statementDate,
    dateFrom: from ? businessDateOf(from) : null,
    openingBalance: opening,
    entries: shown,
    totals: { debit: totalDebit, credit: totalCredit, closing },
    pending: pendingRows,
    summary: {
      invoiced: { count: invoiceCount, amount: money(sums.invoiced) },
      returns: { count: returnCount, amount: money(sums.returns) },
      replacements: {
        count: inPeriod('REPLACEMENT'),
        amount: money(sums.replacements),
      },
      netPurchase: money(sums.invoiced - sums.returns + sums.replacements),
      transport: {
        count: inPeriod('TRANSPORT'),
        amount: money(sums.transport),
      },
      chequesIssued: {
        count: inPeriod('CHEQUE'),
        amount: money(sums.chequesIssued),
      },
      chequesBounced: {
        count: inPeriod('BOUNCED'),
        amount: money(sums.chequesBounced),
      },
      transfers: {
        count: inPeriod('TRANSFER') + inPeriod('CASH'),
        amount: money(sums.transfers),
      },
      refunds: { count: inPeriod('REFUND'), amount: money(sums.refunds) },
      paymentsCleared: {
        count:
          inPeriod('TRANSPORT') +
          inPeriod('CHEQUE') +
          inPeriod('TRANSFER') +
          inPeriod('CASH'),
        amount: paymentsCleared,
      },
      balanceCleared: closing,
      pendingCheques: { count: pendingRows.length, amount: pendingTotal },
      balanceAfterPending: money(closing - pendingTotal),
    },
  };
}
