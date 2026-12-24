import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LiquidCashService } from '../liquid-cash/liquid-cash.service';
import { CreditBalanceService } from '../credit-balance/credit-balance.service';
import { EquityService } from '../equity/equity.service';
import { EFFECTIVE_INVESTMENT_FILTER } from '../common/utils/investment-filters';
import {
  BalanceSheetResponse,
  ReconciliationStatus,
} from './dto/balance-sheet-response.dto';

const ZERO = new Prisma.Decimal(0);

interface CostGapRow {
  source: 'PURCHASE' | 'RETURN' | 'REPLACEMENT';
  documentId: string | null;
  reference: string;
  date: Date;
  productId: string;
  productName: string;
  quantity: number;
  unitCost: Prisma.Decimal;
  costPrice: Prisma.Decimal;
}
const TOLERANCE = new Prisma.Decimal('0.01');

function money(value: Prisma.Decimal): string {
  return value.toFixed(2);
}

/**
 * Read-only reporting service. Every query below is a SELECT/aggregate —
 * this service never calls `.create`/`.update`/`.delete`/`.upsert` on any
 * Prisma model, and never mutates `Product`, `Dealer`, `Order`, `Payment`,
 * `SupplierPayment`, `Investment`, `Expense`, or `CommissionLedgerEntry` in
 * any way. See balance_sheet.md for the full accounting specification this
 * implements — every formula below cites the section it comes from.
 *
 * Composes three existing, unmodified services (LiquidCashService,
 * CreditBalanceService, EquityService) rather than re-deriving their
 * formulas, so this module can never drift from the Liquid Cash / Credit
 * Balance / Equity pages that already show these same underlying numbers.
 */
@Injectable()
export class BalanceSheetService {
  constructor(
    private prisma: PrismaService,
    private liquidCashService: LiquidCashService,
    private creditBalanceService: CreditBalanceService,
    private equityService: EquityService,
  ) {}

  async getSummary(): Promise<BalanceSheetResponse> {
    const [
      liquidCash,
      creditBalance,
      equity,
      arAgg,
      contributionsAgg,
      withdrawalsAgg,
      inventoryRows,
      commissionAgg,
      timingRows,
      costGapRows,
      costGapLines,
    ] = await Promise.all([
      // §6.1, §6.3 — Cash & Bank, Cheques in Hand. Unchanged existing service.
      this.liquidCashService.getSummary(),
      // §7.1, §7.2 — Accounts Payable, Supplier Cheques Issued. Unchanged existing service.
      this.creditBalanceService.getSummary(),
      // §8 — Equity totals (capital, gross profit, expenses, per-investor-share equity). Unchanged existing service.
      this.equityService.getSummary(),
      // §6.2 — Accounts Receivable: read-only aggregate over the existing Dealer.outstandingBalance column.
      this.prisma.dealer.aggregate({ _sum: { outstandingBalance: true } }),
      // §8.1 — Capital Contributions: Σ Investment.amount where amount > 0 (same sign rule EquityService.getHistory() already uses).
      this.prisma.investment.aggregate({
        where: { amount: { gt: 0 }, ...EFFECTIVE_INVESTMENT_FILTER },
        _sum: { amount: true },
      }),
      // §8.2 — Owner Withdrawals: Σ Investment.amount where amount < 0 (a negative number).
      this.prisma.investment.aggregate({
        where: { amount: { lt: 0 }, ...EFFECTIVE_INVESTMENT_FILTER },
        _sum: { amount: true },
      }),
      // §6.4, §11 — Inventory value: SUM(currentStock × costPrice), read-only raw aggregate.
      this.prisma.$queryRaw<{ value: Prisma.Decimal | null }[]>`
        SELECT SUM("currentStock" * "costPrice") AS value FROM "Product"
      `,
      // §7.3, §10 — Commission Payable (memorandum only, never summed into liabilities below).
      this.prisma.commissionLedgerEntry.aggregate({
        where: { status: { in: ['PENDING', 'APPROVED'] } },
        _sum: { amount: true },
        _count: true,
      }),
      // §12, §13.2 — in-flight order reserved-cost value: orders that have reserved stock
      // (APPROVED/PACKED/DELIVERED) but not yet booked AR/profit (which only happens at COMPLETED).
      this.prisma.$queryRaw<{ value: Prisma.Decimal | null; count: bigint }[]>`
        SELECT SUM(oi.quantity * p."costPrice") AS value, COUNT(DISTINCT o.id) AS count
        FROM "OrderItem" oi
        JOIN "Order" o ON o.id = oi."orderId"
        JOIN "Product" p ON p.id = oi."productId"
        WHERE o.status IN ('APPROVED', 'PACKED', 'DELIVERED')
      `,
      // Cost price gap: stock and cost of sales use Product.costPrice, but what
      // we owe a supplier uses the bill's unitCost. Per line, (costPrice −
      // unitCost) × quantity: purchases and replacements add it, returns take
      // it off. Read only.
      this.prisma.$queryRaw<
        {
          purchases: Prisma.Decimal | null;
          returns: Prisma.Decimal | null;
          replacements: Prisma.Decimal | null;
        }[]
      >`
        SELECT
          (SELECT SUM(i.quantity * (p."costPrice" - i."unitCost")) FROM "PurchaseItem" i
             JOIN "Product" p ON p.id = i."productId") AS purchases,
          (SELECT SUM(i.quantity * (p."costPrice" - i."unitCost")) FROM "PurchaseReturnItem" i
             JOIN "Product" p ON p.id = i."productId") AS returns,
          (SELECT SUM(i.quantity * (p."costPrice" - i."unitCost")) FROM "PurchaseReturnReplacementItem" i
             JOIN "Product" p ON p.id = i."productId") AS replacements
      `,
      // The lines behind that gap, biggest first, so they can be checked.
      this.prisma.$queryRaw<CostGapRow[]>`
        SELECT * FROM (
          SELECT 'PURCHASE' AS source, pu.id AS "documentId", pu."invoiceNumber" AS reference,
                 pu."purchaseDate" AS date, p.id AS "productId", p.name AS "productName",
                 i.quantity, i."unitCost", p."costPrice"
          FROM "PurchaseItem" i JOIN "Product" p ON p.id = i."productId"
          JOIN "Purchase" pu ON pu.id = i."purchaseId"
          WHERE i."unitCost" <> p."costPrice"
          UNION ALL
          SELECT 'RETURN', r."purchaseId", r."returnNumber", r."returnDate", p.id, p.name,
                 i.quantity, i."unitCost", p."costPrice"
          FROM "PurchaseReturnItem" i JOIN "Product" p ON p.id = i."productId"
          JOIN "PurchaseReturn" r ON r.id = i."purchaseReturnId"
          WHERE i."unitCost" <> p."costPrice"
          UNION ALL
          SELECT 'REPLACEMENT', r."purchaseId", r."returnNumber", rep."receivedDate", p.id, p.name,
                 i.quantity, i."unitCost", p."costPrice"
          FROM "PurchaseReturnReplacementItem" i JOIN "Product" p ON p.id = i."productId"
          JOIN "PurchaseReturnReplacement" rep ON rep.id = i."replacementId"
          JOIN "PurchaseReturn" r ON r.id = rep."purchaseReturnId"
          WHERE i."unitCost" <> p."costPrice"
        ) gaps
        ORDER BY ABS(quantity * ("costPrice" - "unitCost")) DESC
        LIMIT 20
      `,
    ]);

    // ---- Assets (§6) ----
    // LiquidCashService already reduces its figures to JS numbers internally (existing,
    // unmodified behavior) — wrapped in Decimal here so every further sum in *this* module
    // is Decimal-safe, without changing what LiquidCashService itself returns.
    const cashAndBank = new Prisma.Decimal(liquidCash.balance);
    const chequesInHand = new Prisma.Decimal(liquidCash.pendingDealerCheques);
    // A supplier's refund cheque not yet cleared: the payable already counts
    // it (credit-balance), the bank doesn't yet — the mirror of chequesInHand.
    const refundChequesReceivable = new Prisma.Decimal(
      liquidCash.pendingRefundChequesIn,
    );
    // Customer wallet money (extra paid, kept for their next invoice) is
    // owed back to them — a liability, Customer Advances. outstandingBalance
    // already nets it off what dealers owe, so it's added back here to keep
    // receivables gross; the equation is unchanged (same amount both sides).
    const customerAdvances = new Prisma.Decimal(
      creditBalance.customerWallets ?? 0,
    );
    const accountsReceivable = (arAgg._sum.outstandingBalance ?? ZERO).add(
      customerAdvances,
    );
    const inventory = inventoryRows?.[0]?.value ?? ZERO;
    const supplierAdvances = new Prisma.Decimal(
      creditBalance.supplierReceivables,
    );
    // Stock already taken off the shelf for orders not yet completed
    // (APPROVED/PACKED/DELIVERED): still the business's until the sale is
    // booked at COMPLETED, so it stays an asset, at cost.
    const stockOnOpenOrders = timingRows?.[0]?.value ?? ZERO;
    const inFlightOrderCount = Number(timingRows?.[0]?.count ?? 0);
    const totalCurrentAssets = cashAndBank
      .add(stockOnOpenOrders)
      .add(accountsReceivable)
      .add(chequesInHand)
      .add(refundChequesReceivable)
      .add(supplierAdvances)
      .add(inventory);
    const totalNonCurrentAssets = ZERO; // §14 — Fixed Assets unsupported, not summed in as 0-with-data
    const totalAssets = totalCurrentAssets.add(totalNonCurrentAssets);

    // ---- Liabilities (§7) — commissionPayable deliberately excluded, see memorandum below ----
    const accountsPayable = new Prisma.Decimal(creditBalance.supplierPayables);
    const supplierChequesIssued = new Prisma.Decimal(
      creditBalance.pendingChequeSettlements,
    );
    // A refund cheque we wrote to a dealer, not yet cleared: the dealer's
    // balance already counts it, the bank doesn't yet.
    const refundChequesIssued = new Prisma.Decimal(
      liquidCash.pendingRefundChequesOut,
    );
    const totalCurrentLiabilities = accountsPayable
      .add(supplierChequesIssued)
      .add(refundChequesIssued)
      .add(customerAdvances);
    const totalNonCurrentLiabilities = ZERO; // §14 — Business Loans unsupported
    const totalLiabilities = totalCurrentLiabilities.add(
      totalNonCurrentLiabilities,
    );

    // ---- Equity (§8) — independently sourced from EquityService; never derived from Assets/Liabilities ----
    const capitalContributions = contributionsAgg._sum.amount ?? ZERO;
    const ownerWithdrawals = withdrawalsAgg._sum.amount ?? ZERO; // already negative
    // Gross, all-time accumulated earnings of the business (totalProfit − totalExpenses) —
    // NOT the same as (totalEquity − totalInvestment) whenever investor profit-share
    // percentages don't sum to 100% (see reconciliation.knownUnallocatedEquityDifference below).
    const accumulatedEarningsGross = equity.totals.totalProfit.sub(
      equity.totals.totalExpenses,
    );
    // The authoritative bottom-line equity figure used in the balance equation — read only
    // from EquityService, never recomputed, never used as a plug (§16.4/§19 no-plug rule).
    const investorEquity = equity.totals.totalEquity;
    // Opening balance, evidenced corrections and settlement-payout reversals
    // (CashAdjustment) move Liquid Cash with no other counterpart in this
    // system, so they sit in equity — an opening balance is the capital the
    // business held before it started using the system.
    const cashAdjustments = new Prisma.Decimal(liquidCash.openingBalance).add(
      liquidCash.totalAdjustments,
    );
    const totalEquity = investorEquity.add(cashAdjustments);

    // ---- Reconciliation (§13, extended per §13.6 addendum) ----
    const liabilitiesAndEquity = totalLiabilities.add(totalEquity);
    const rawDifference = totalAssets.sub(liabilitiesAndEquity);

    // Known difference #1 — cost price gap: stock and profit use the product's
    // current cost price, payables use what the bill said. Explained, line by
    // line, in costPriceGaps; fixing a wrong cost price removes it.
    const gap = costGapRows?.[0];
    const knownCostPriceDifference = (gap?.purchases ?? ZERO)
      .sub(gap?.returns ?? ZERO)
      .add(gap?.replacements ?? ZERO);
    const costPriceGaps = (costGapLines ?? []).map((row) => {
      const unitCost = new Prisma.Decimal(row.unitCost);
      const costPrice = new Prisma.Decimal(row.costPrice);
      const perUnit = costPrice.sub(unitCost);
      const sign = row.source === 'RETURN' ? -1 : 1;
      return {
        source: row.source,
        documentId: row.documentId,
        reference: row.reference,
        date: new Date(row.date).toISOString(),
        productId: row.productId,
        productName: row.productName,
        quantity: Number(row.quantity),
        unitCost: money(unitCost),
        costPrice: money(costPrice),
        difference: money(perUnit.mul(row.quantity).mul(sign)),
      };
    });

    // Known difference #2 — unallocated investor profit share (§13.6 addendum, discovered
    // during implementation): assertProfitShareWithinLimit (investors.service.ts) only
    // caps the total at <= 100%, it never requires exactly 100%. EquityService.totalEquity
    // therefore only attributes `percentageTotal`% of net earnings to named investors — any
    // remainder is real value sitting in Assets (backed by real profit) with no corresponding
    // entry in totalEquity. Computed purely from EquityService's own already-returned totals;
    // EquityService itself is not touched or re-derived.
    const investorPercentageTotal = equity.totals.percentageTotal;
    const knownUnallocatedEquityDifference = accumulatedEarningsGross.sub(
      investorEquity.sub(equity.totals.totalInvestment),
    );

    // Known difference #3 — transport charges (LC-08/LC-15). A purchase's
    // transportCharges are deducted from what we owe the supplier
    // (supplier-borne, balance_sheet.md §7.1), but nothing records where that
    // value went: no cash payment to a transporter and no cost or expense.
    // So the payable falls with no other entry and assets exceed
    // liabilities + equity by exactly the total charge. Which counterpart is
    // right is a business decision (see accountingWarnings); until it is
    // made the gap is named here rather than left unexplained.
    const knownTransportChargeDifference = new Prisma.Decimal(
      creditBalance.totalTransportCharges,
    );

    const knownDifference = knownCostPriceDifference
      .add(knownUnallocatedEquityDifference)
      .add(knownTransportChargeDifference);
    const unexplainedDifference = rawDifference.sub(knownDifference);

    let status: ReconciliationStatus;
    if (rawDifference.abs().lessThan(TOLERANCE)) {
      status = 'BALANCED';
    } else if (unexplainedDifference.abs().lessThan(TOLERANCE)) {
      status = 'BALANCED_WITH_KNOWN_TIMING_DIFFERENCE';
    } else {
      status = 'UNBALANCED';
    }

    // ---- Commission Payable — memorandum only, §10 Option B. Never added to any total above. ----
    const commissionPayableValue = commissionAgg._sum.amount ?? ZERO;
    const commissionPayableCount = commissionAgg._count ?? 0;

    const accountingWarnings: string[] = [
      'commissionPayable (see memorandum) is excluded from totalLiabilities and the balance-sheet equation — the system currently recognizes commission expense only when the settlement is paid (cash basis), so there is no corresponding reduction to accumulatedEarnings while commission is PENDING/APPROVED. See balance_sheet.md §10 for the full analysis and the accrual-basis alternative this specification did not choose.',
      'Inventory is valued at Product.costPrice (current cost), not a per-lot historical cost basis — if costPrice has changed between purchases, this valuation does not reflect FIFO/weighted-average cost. See balance_sheet.md §11.3.',
    ];
    if (!knownTransportChargeDifference.isZero()) {
      accountingWarnings.push(
        `${money(knownTransportChargeDifference)} of purchase transport charges was deducted from supplier payables with no recorded counterpart ` +
          '(no cash payment to a transporter, no cost or expense) — reported as reconciliation.knownTransportChargeDifference. ' +
          'If the business pays transporters itself, those payments must be recorded as cash outflows; if the supplier pays and only invoices net, the charge should reduce the purchase cost instead.',
      );
    }
    if (investorPercentageTotal.lessThan(100)) {
      accountingWarnings.push(
        `Investor profit-share percentages total ${investorPercentageTotal.toString()}%, not 100% — ` +
          `${money(knownUnallocatedEquityDifference)} of accumulated earnings is not attributed to any ` +
          "investor's equity (see reconciliation.knownUnallocatedEquityDifference). This is disclosed, not corrected — EquityService is unchanged.",
      );
    }

    return {
      asOf: new Date().toISOString(),
      assets: {
        current: {
          cashAndBank: money(cashAndBank),
          stockOnOpenOrders: money(stockOnOpenOrders),
          accountsReceivable: money(accountsReceivable),
          chequesInHand: money(chequesInHand),
          refundChequesReceivable: money(refundChequesReceivable),
          inventory: money(inventory),
          supplierAdvances: money(supplierAdvances),
          prepaidExpenses: null,
          otherCurrentAssets: null,
          totalCurrentAssets: money(totalCurrentAssets),
        },
        nonCurrent: {
          fixedAssets: null,
          accumulatedDepreciation: null,
          totalNonCurrentAssets: money(totalNonCurrentAssets),
        },
        totalAssets: money(totalAssets),
      },
      liabilities: {
        current: {
          accountsPayable: money(accountsPayable),
          supplierChequesIssued: money(supplierChequesIssued),
          refundChequesIssued: money(refundChequesIssued),
          taxPayable: null,
          accruedExpenses: null,
          customerAdvances: money(customerAdvances),
          totalCurrentLiabilities: money(totalCurrentLiabilities),
        },
        nonCurrent: {
          loans: null,
          totalNonCurrentLiabilities: money(totalNonCurrentLiabilities),
        },
        totalLiabilities: money(totalLiabilities),
      },
      equity: {
        capitalContributions: money(capitalContributions),
        ownerWithdrawals: money(ownerWithdrawals),
        accumulatedEarnings: money(accumulatedEarningsGross),
        investorEquity: money(investorEquity),
        cashAdjustments: money(cashAdjustments),
        totalEquity: money(totalEquity),
      },
      summary: {
        totalAssets: money(totalAssets),
        totalLiabilities: money(totalLiabilities),
        totalEquity: money(totalEquity),
        liabilitiesAndEquity: money(liabilitiesAndEquity),
        rawDifference: money(rawDifference),
      },
      reconciliation: {
        knownCostPriceDifference: money(knownCostPriceDifference),
        costPriceGaps,
        knownUnallocatedEquityDifference: money(
          knownUnallocatedEquityDifference,
        ),
        knownTransportChargeDifference: money(knownTransportChargeDifference),
        knownDifference: money(knownDifference),
        unexplainedDifference: money(unexplainedDifference),
        inFlightOrderCount,
        investorPercentageTotal: investorPercentageTotal.toString(),
        status,
      },
      memorandum: {
        commissionPayable: {
          value: money(commissionPayableValue),
          includedInTotals: false,
          pendingOrApprovedLineCount: commissionPayableCount,
        },
      },
      counts: {
        customerCheques: Number(liquidCash.pendingDealerChequeCount ?? 0),
        supplierCheques: Number(liquidCash.pendingSupplierChequeCount ?? 0),
        openOrders: inFlightOrderCount,
      },
      accountingWarnings,
      unsupported: [
        'assets.current.prepaidExpenses',
        'assets.current.otherCurrentAssets',
        'assets.nonCurrent.fixedAssets',
        'assets.nonCurrent.accumulatedDepreciation',
        'liabilities.current.taxPayable',
        'liabilities.current.accruedExpenses',
        'liabilities.nonCurrent.loans',
      ],
    };
  }
}
