/**
 * Response shape for GET /balance-sheet — see balance_sheet.md §17 for the
 * full accounting specification behind every field. All monetary fields are
 * fixed-2-decimal-place strings (never JS `number`) to avoid floating-point
 * error; every underlying calculation is done with `Prisma.Decimal`.
 *
 * `null` = category genuinely unsupported by the current schema (no data
 * model exists — balance_sheet.md §14). Never coerced to `0` and never
 * summed into a total.
 */

export type ReconciliationStatus =
  'BALANCED' | 'BALANCED_WITH_KNOWN_TIMING_DIFFERENCE' | 'UNBALANCED';

export interface BalanceSheetResponse {
  asOf: string;

  assets: {
    current: {
      cashAndBank: string;
      /** Stock taken for orders not yet completed (APPROVED/PACKED/DELIVERED), at cost. */
      stockOnOpenOrders: string;
      accountsReceivable: string;
      chequesInHand: string;
      /** Supplier refund cheques received, not yet cleared. */
      refundChequesReceivable: string;
      inventory: string;
      supplierAdvances: string;
      prepaidExpenses: null;
      otherCurrentAssets: null;
      totalCurrentAssets: string;
    };
    nonCurrent: {
      fixedAssets: null;
      accumulatedDepreciation: null;
      totalNonCurrentAssets: string;
    };
    totalAssets: string;
  };

  liabilities: {
    current: {
      accountsPayable: string;
      supplierChequesIssued: string;
      /** Dealer refund cheques written, not yet cleared. */
      refundChequesIssued: string;
      taxPayable: null;
      accruedExpenses: null;
      /** Customer wallet money — extra paid, owed back until used or refunded. */
      customerAdvances: string;
      totalCurrentLiabilities: string;
    };
    nonCurrent: {
      loans: null;
      totalNonCurrentLiabilities: string;
    };
    totalLiabilities: string;
  };

  /** balance_sheet.md §8 — independently sourced from EquityService, never derived from Assets/Liabilities. */
  equity: {
    capitalContributions: string;
    ownerWithdrawals: string;
    accumulatedEarnings: string;
    /** EquityService's total (contributions + attributed earnings). */
    investorEquity: string;
    /** Opening balance + cash adjustments (CashAdjustment) — no other counterpart. */
    cashAdjustments: string;
    /** investorEquity + cashAdjustments. */
    totalEquity: string;
  };

  summary: {
    totalAssets: string;
    totalLiabilities: string;
    totalEquity: string;
    liabilitiesAndEquity: string;
    rawDifference: string;
  };

  /**
   * balance_sheet.md §13, extended (see §13.6 addendum): the equation has
   * two independent, self-explaining "known" difference sources under this
   * system's current architecture — the APPROVED→COMPLETED order-timing gap,
   * and any investor profit-share percentage total under 100% (unallocated
   * accumulated earnings that exist in Assets but aren't attributed to any
   * investor's equity). Both are broken out individually so an administrator
   * can see which one (if either) explains a nonzero rawDifference.
   */
  reconciliation: {
    /** Stock and profit use the current cost price, payables the bill's cost: Σ (costPrice − unitCost) × qty. */
    knownCostPriceDifference: string;
    /** The bill, return and replacement lines behind knownCostPriceDifference, biggest first (up to 20). */
    costPriceGaps: {
      source: 'PURCHASE' | 'RETURN' | 'REPLACEMENT';
      /** The purchase the line belongs to. */
      documentId: string | null;
      reference: string;
      date: string;
      productId: string;
      productName: string;
      quantity: number;
      unitCost: string;
      costPrice: string;
      /** Signed effect on assets less liabilities and equity. */
      difference: string;
    }[];
    knownUnallocatedEquityDifference: string;
    /** Transport charges deducted from payables with no recorded counterpart (LC-08). */
    knownTransportChargeDifference: string;
    knownDifference: string;
    unexplainedDifference: string;
    /** Orders whose stock is in stockOnOpenOrders. */
    inFlightOrderCount: number;
    investorPercentageTotal: string;
    status: ReconciliationStatus;
  };

  /**
   * balance_sheet.md §10 — real, computed, but deliberately excluded from
   * every official total (Option B). Never summed into totalLiabilities.
   */
  memorandum: {
    commissionPayable: {
      value: string;
      includedInTotals: false;
      pendingOrApprovedLineCount: number;
    };
  };

  /** How many items sit behind a few lines, for plain labels. */
  counts: {
    customerCheques: number;
    supplierCheques: number;
    openOrders: number;
  };
  accountingWarnings: string[];
  unsupported: string[];
}
