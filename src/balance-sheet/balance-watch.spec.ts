import { Prisma } from '@prisma/client';
import { BalanceWatchService, isByHand } from './balance-watch.service';
import { diffLines, foldNetZero } from './balance-watch.utils';
import { BalanceSheetResponse } from './dto/balance-sheet-response.dto';

describe('balance watch helpers', () => {
  it('keeps only the lines that moved, signed', () => {
    expect(
      diffLines(
        { inventory: '100.00', cashAndBank: '50.00' },
        { inventory: '129.00', cashAndBank: '50.00', accountsPayable: '-5' },
      ),
    ).toEqual({ inventory: '29.00', accountsPayable: '-5.00' });
  });

  it('folds runs that cancel out and keeps what makes up the total', () => {
    // +1 -1 (net 0), then +3 +8 -3 -8 (net 0), then +1 +1
    const steps = foldNetZero([1, -1, 3, 8, -3, -8, 1, 1], (v) => v);
    expect(steps.map((s) => s.kind)).toEqual([
      'group',
      'group',
      'item',
      'item',
    ]);
    expect(steps[2]).toMatchObject({ before: 0, after: 1 });
    expect(steps[3]).toMatchObject({ before: 1, after: 2 });
  });
});

function summary(unexplained: string, inventory = '0.00') {
  const zero = '0.00';
  return {
    assets: {
      current: {
        cashAndBank: zero,
        chequesInHand: zero,
        accountsReceivable: zero,
        inventory,
        stockOnOpenOrders: zero,
        refundChequesReceivable: zero,
        supplierAdvances: zero,
      },
    },
    liabilities: {
      current: {
        accountsPayable: zero,
        supplierChequesIssued: zero,
        refundChequesIssued: zero,
        customerAdvances: zero,
      },
    },
    equity: {
      capitalContributions: zero,
      ownerWithdrawals: zero,
      accumulatedEarnings: zero,
      investorEquity: zero,
      cashAdjustments: zero,
    },
    reconciliation: {
      knownCostPriceDifference: zero,
      knownUnallocatedEquityDifference: zero,
      knownTransportChargeDifference: zero,
      unexplainedDifference: unexplained,
    },
    summary: {
      totalAssets: inventory,
      totalLiabilities: zero,
      totalEquity: zero,
    },
  } as unknown as BalanceSheetResponse;
}

type Row = Record<string, unknown>;
type UpdateArgs = { where: { version: number }; data: Row };
type DataArgs = { data: Row };

describe('BalanceWatchService.record', () => {
  let state: Record<string, unknown> | null;
  let checks: Record<string, unknown>[];
  let prisma: Record<string, unknown>;

  beforeEach(() => {
    state = null;
    checks = [];
    const tx = {
      balanceCheckState: {
        updateMany: jest.fn(({ where, data }: UpdateArgs) => {
          if (!state || state.version !== where.version) return { count: 0 };
          state = { ...state, ...data, version: state.version + 1 };
          return { count: 1 };
        }),
      },
      balanceCheck: {
        create: jest.fn(({ data }: DataArgs) => checks.push(data)),
      },
    };
    prisma = {
      activityLog: {
        findMany: jest.fn(() => [{ id: 'act-1' }]),
      },
      balanceCheckState: {
        findUnique: jest.fn(() => state),
        create: jest.fn(({ data }: DataArgs) => {
          state = { ...data, version: 0 };
        }),
      },
      balanceCheck: {
        create: jest.fn(({ data }: DataArgs) => checks.push(data)),
      },
      $transaction: jest.fn((arg: ((t: typeof tx) => unknown) | unknown[]) =>
        typeof arg === 'function' ? Promise.resolve(arg(tx)) : Promise.all(arg),
      ),
    };
  });

  const service = () => new BalanceWatchService(prisma as never, {} as never);

  it('starts tracking with a baseline, then stores only real moves', async () => {
    const watch = service();
    await watch.record(
      summary('58000.00'),
      'Balance sheet opened',
      new Date(1000),
    );
    expect(checks).toHaveLength(1);
    expect(checks[0].kind).toBe('BASELINE');

    // Nothing moved: the state advances, no new row.
    await watch.record(
      summary('58000.00'),
      'POST /payments (admin)',
      new Date(2000),
    );
    expect(checks).toHaveLength(1);
    expect((state as { windowTo: Date }).windowTo).toEqual(new Date(2000));

    // Stock added by hand: one row with the move and the action.
    await watch.record(
      summary('87000.00', '29000.00'),
      'POST /inventory/adjust (admin)',
      new Date(3000),
    );
    expect(checks).toHaveLength(2);
    expect(checks[1]).toMatchObject({
      kind: 'CHANGE',
      activityIds: ['act-1'],
      lineChanges: {
        inventory: '29000.00',
        totalAssets: '29000.00',
        unexplainedDifference: '29000.00',
      },
    });
    expect((checks[1].change as Prisma.Decimal).toFixed(2)).toBe('29000.00');
  });

  it('never lets an older check overwrite a newer one', async () => {
    const watch = service();
    await watch.record(summary('0.00'), 'Balance sheet opened', new Date(5000));
    await watch.record(summary('100.00'), 'late check', new Date(4000));
    expect(checks).toHaveLength(1);
    expect(
      (state as { unexplained: Prisma.Decimal }).unexplained.toFixed(2),
    ).toBe('0.00');
  });
});

describe('isByHand', () => {
  it('tells typed reasons from stock moved by a document', () => {
    expect(isByHand('Found in store')).toBe(true);
    expect(isByHand('Opening stock')).toBe(true);
    expect(isByHand(null)).toBe(true);
    expect(isByHand('a3e24f62-7dce-4d0a-93cd-4ea0bae94cc5')).toBe(false);
    expect(isByHand('Reversal of deleted purchase #260')).toBe(false);
    expect(isByHand('Reversed for edit of purchase MAIN-INV-000042')).toBe(
      false,
    );
  });
});
