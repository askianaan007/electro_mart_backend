import { Prisma } from '@prisma/client';

const ZERO = new Prisma.Decimal(0);

/**
 * Single source of truth for what the business owes a supplier (positive) or
 * is owed by them (negative). CreditsService (per supplier) and
 * CreditBalanceService (company-wide, and through it the dashboard and
 * balance sheet) both use it; the SQL running-balance ledger in
 * CreditBalanceService.getHistory mirrors the same signs.
 */

// A settlement cheque reduces what's owed as soon as it's recorded (PENDING
// or CLEARED) — writing the cheque is the commitment to pay. Only if it
// actually bounces (RETURNED) does the debt come back.
export const EFFECTIVE_PAYMENT_FILTER: Prisma.SupplierPaymentWhereInput = {
  NOT: { mode: 'CHEQUE', chequeStatus: 'RETURNED' },
};

// Same rule for money a supplier refunds us, plus a cancelled refund never
// counts.
export const EFFECTIVE_SUPPLIER_REFUND_FILTER: Prisma.RefundWhereInput = {
  party: 'SUPPLIER',
  cancelledAt: null,
  NOT: { mode: 'CHEQUE', chequeStatus: 'RETURNED' },
};

export interface SupplierBalanceComponents {
  purchases: Prisma.Decimal;
  transportCharges: Prisma.Decimal;
  returns: Prisma.Decimal;
  // Goods the supplier sent in place of returned ones — reverses the credit
  // those returns took off (PurchaseReturnReplacement, LC-25).
  replacements: Prisma.Decimal;
  settled: Prisma.Decimal;
  // Cash the supplier paid back to clear a credit they owed us (LC-12).
  refundsReceived: Prisma.Decimal;
}

export function supplierBalance(c: SupplierBalanceComponents): Prisma.Decimal {
  return c.purchases
    .sub(c.returns)
    .add(c.replacements)
    .sub(c.settled)
    .sub(c.transportCharges)
    .add(c.refundsReceived);
}

/** Every component of one supplier's balance (or all suppliers' when supplierId is omitted). */
export async function computeSupplierBalance(
  client: Prisma.TransactionClient,
  supplierId?: string,
) {
  const bySupplier = supplierId ? { supplierId } : {};
  const [purchaseAgg, returnAgg, replacementAgg, paymentAgg, refundAgg] =
    await Promise.all([
      client.purchase.aggregate({
        where: bySupplier,
        _sum: { totalValue: true, transportCharges: true },
      }),
      client.purchaseReturn.aggregate({
        where: bySupplier,
        _sum: { totalAmount: true },
      }),
      client.purchaseReturnReplacement.aggregate({
        where: bySupplier,
        _sum: { totalAmount: true },
      }),
      client.supplierPayment.aggregate({
        where: { ...bySupplier, ...EFFECTIVE_PAYMENT_FILTER },
        _sum: { amount: true },
      }),
      client.refund.aggregate({
        where: { ...bySupplier, ...EFFECTIVE_SUPPLIER_REFUND_FILTER },
        _sum: { amount: true },
      }),
    ]);

  const components: SupplierBalanceComponents = {
    purchases: purchaseAgg._sum.totalValue ?? ZERO,
    transportCharges: purchaseAgg._sum.transportCharges ?? ZERO,
    returns: returnAgg._sum.totalAmount ?? ZERO,
    replacements: replacementAgg._sum.totalAmount ?? ZERO,
    settled: paymentAgg._sum.amount ?? ZERO,
    refundsReceived: refundAgg._sum.amount ?? ZERO,
  };
  return { ...components, balance: supplierBalance(components) };
}

/** Preserve each counterparty's position before splitting assets and liabilities. */
export async function computeGrossSupplierPosition(
  client: Prisma.TransactionClient,
) {
  const [row] = await client.$queryRaw<
    Array<{ payables: Prisma.Decimal; receivables: Prisma.Decimal }>
  >`
    WITH movements AS (
      SELECT "supplierId", SUM("totalValue" - "transportCharges") AS amount FROM "Purchase" GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", -SUM("totalAmount") FROM "PurchaseReturn" GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", SUM("totalAmount") FROM "PurchaseReturnReplacement" GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", -SUM(amount) FROM "SupplierPayment"
      WHERE NOT (mode = 'CHEQUE' AND "chequeStatus" = 'RETURNED') GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", SUM(amount) FROM "Refund"
      WHERE party = 'SUPPLIER' AND "cancelledAt" IS NULL
        AND NOT (mode = 'CHEQUE' AND "chequeStatus" = 'RETURNED') GROUP BY "supplierId"
    ), balances AS (
      SELECT SUM(amount) AS balance FROM movements GROUP BY "supplierId"
    )
    SELECT COALESCE(SUM(balance) FILTER (WHERE balance > 0), 0) AS payables,
           COALESCE(SUM(-balance) FILTER (WHERE balance < 0), 0) AS receivables
    FROM balances
  `;
  return row;
}

/**
 * Per supplier: the balance (same signs as supplierBalance), how many
 * purchases, and the last purchase date. Read only; one query for a page.
 */
export async function supplierBalancesFor(
  client: Prisma.TransactionClient,
  supplierIds: string[],
) {
  const result = new Map<
    string,
    {
      balance: Prisma.Decimal;
      purchaseCount: number;
      lastPurchaseAt: Date | null;
    }
  >();
  if (supplierIds.length === 0) return result;
  const ids = Prisma.join(supplierIds);
  const rows = await client.$queryRaw<
    Array<{
      supplierId: string;
      balance: Prisma.Decimal | null;
      purchaseCount: bigint;
      lastPurchaseAt: Date | null;
    }>
  >`
    WITH movements AS (
      SELECT "supplierId", SUM("totalValue" - "transportCharges") AS amount FROM "Purchase"
      WHERE "supplierId" IN (${ids}) GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", -SUM("totalAmount") FROM "PurchaseReturn"
      WHERE "supplierId" IN (${ids}) GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", SUM("totalAmount") FROM "PurchaseReturnReplacement"
      WHERE "supplierId" IN (${ids}) GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", -SUM(amount) FROM "SupplierPayment"
      WHERE "supplierId" IN (${ids}) AND NOT (mode = 'CHEQUE' AND "chequeStatus" = 'RETURNED')
      GROUP BY "supplierId"
      UNION ALL
      SELECT "supplierId", SUM(amount) FROM "Refund"
      WHERE "supplierId" IN (${ids}) AND party = 'SUPPLIER' AND "cancelledAt" IS NULL
        AND NOT (mode = 'CHEQUE' AND "chequeStatus" = 'RETURNED')
      GROUP BY "supplierId"
    ), balances AS (
      SELECT "supplierId", SUM(amount) AS balance FROM movements GROUP BY "supplierId"
    ), buying AS (
      SELECT "supplierId", COUNT(*) AS "purchaseCount", MAX("purchaseDate") AS "lastPurchaseAt"
      FROM "Purchase" WHERE "supplierId" IN (${ids}) AND "cancelledAt" IS NULL GROUP BY "supplierId"
    )
    SELECT s.id AS "supplierId", b.balance, COALESCE(p."purchaseCount", 0) AS "purchaseCount", p."lastPurchaseAt"
    FROM "Supplier" s
    LEFT JOIN balances b ON b."supplierId" = s.id
    LEFT JOIN buying p ON p."supplierId" = s.id
    WHERE s.id IN (${ids})
  `;
  for (const row of rows) {
    result.set(row.supplierId, {
      balance: row.balance ?? ZERO,
      purchaseCount: Number(row.purchaseCount),
      lastPurchaseAt: row.lastPurchaseAt,
    });
  }
  return result;
}
