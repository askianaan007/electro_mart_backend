import { Prisma } from '@prisma/client';
import { BalanceSheetResponse } from './dto/balance-sheet-response.dto';

/** Balance sheet lines kept at each check, by key. Money as 2-decimal strings. */
export type BalanceLines = Record<string, string>;

/**
 * Every line the balance sheet adds up, flattened, so two checks can be
 * compared line by line. Totals and the unexplained amount are kept too.
 */
export function balanceLines(s: BalanceSheetResponse): BalanceLines {
  const a = s.assets.current;
  const l = s.liabilities.current;
  const e = s.equity;
  const r = s.reconciliation;
  return {
    cashAndBank: a.cashAndBank,
    chequesInHand: a.chequesInHand,
    accountsReceivable: a.accountsReceivable,
    inventory: a.inventory,
    stockOnOpenOrders: a.stockOnOpenOrders,
    refundChequesReceivable: a.refundChequesReceivable,
    supplierAdvances: a.supplierAdvances,
    accountsPayable: l.accountsPayable,
    supplierChequesIssued: l.supplierChequesIssued,
    refundChequesIssued: l.refundChequesIssued,
    customerAdvances: l.customerAdvances,
    capitalContributions: e.capitalContributions,
    ownerWithdrawals: e.ownerWithdrawals,
    accumulatedEarnings: e.accumulatedEarnings,
    investorEquity: e.investorEquity,
    cashAdjustments: e.cashAdjustments,
    knownCostPriceDifference: r.knownCostPriceDifference,
    knownUnallocatedEquityDifference: r.knownUnallocatedEquityDifference,
    knownTransportChargeDifference: r.knownTransportChargeDifference,
    totalAssets: s.summary.totalAssets,
    totalLiabilities: s.summary.totalLiabilities,
    totalEquity: s.summary.totalEquity,
    unexplainedDifference: r.unexplainedDifference,
  };
}

/** The lines that moved between two checks, as signed 2-decimal strings. */
export function diffLines(before: unknown, after: BalanceLines): BalanceLines {
  const prev = (before && typeof before === 'object' ? before : {}) as Record<
    string,
    unknown
  >;
  const out: BalanceLines = {};
  for (const [key, value] of Object.entries(after)) {
    const delta = new Prisma.Decimal(value ?? 0).sub(
      new Prisma.Decimal(
        typeof prev[key] === 'string' || typeof prev[key] === 'number'
          ? prev[key]
          : 0,
      ),
    );
    if (delta.abs().gte('0.005')) out[key] = delta.toFixed(2);
  }
  return out;
}

export type Folded<T> =
  | { kind: 'item'; item: T; before: number; after: number }
  | { kind: 'group'; items: T[]; at: number };

/**
 * Walks events in time order with a running total (in cents) and folds
 * every run that comes back to where it started: those cancelled each other
 * out and changed nothing. What is left is what still makes up the total.
 */
export function foldNetZero<T>(
  items: T[],
  cents: (item: T) => number,
): Folded<T>[] {
  const running = [0];
  for (const item of items)
    running.push(running[running.length - 1] + cents(item));
  const out: Folded<T>[] = [];
  let i = 0;
  while (i < items.length) {
    let end = -1;
    for (let j = i; j < items.length; j++) {
      if (running[j + 1] === running[i]) {
        end = j;
        break;
      }
    }
    if (end >= 0) {
      out.push({
        kind: 'group',
        items: items.slice(i, end + 1),
        at: running[i],
      });
      i = end + 1;
    } else {
      out.push({
        kind: 'item',
        item: items[i],
        before: running[i],
        after: running[i + 1],
      });
      i += 1;
    }
  }
  return out;
}

/** Money to whole cents, for exact running totals. */
export const toCents = (value: Prisma.Decimal | string | number) =>
  Math.round(Number(value) * 100);
