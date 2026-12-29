import { Injectable, Logger } from '@nestjs/common';
import { BalanceCheckKind, InventoryLogType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BalanceSheetService } from './balance-sheet.service';
import { BalanceSheetResponse } from './dto/balance-sheet-response.dto';
import {
  BalanceLines,
  balanceLines,
  diffLines,
  foldNetZero,
  toCents,
} from './balance-watch.utils';

const STATE_ID = 'main';
/**
 * An action's entry can commit a little after a check has started; looking
 * back this far (longer than any transaction may run) catches it, and
 * recentIds stops it being counted twice.
 */
const OVERLAP_MS = 2 * 60 * 1000;
/** Stock log and its activity entry are written in the same save. */
const SAME_SAVE_MS = 2 * 60 * 1000;
const TOLERANCE = new Prisma.Decimal('0.01');
const MAX_IDS = 50;
/**
 * Stock moves written by a document: its id, or a purchase edit or delete
 * undoing its own stock. Anything else on an adjustment was typed by hand
 * (Adjust stock, or "Opening stock" on a new product).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BY_DOCUMENT =
  /^(Reversed for edit of purchase |Reversal of deleted purchase )/;
export const isByHand = (reference: string | null) =>
  !reference || !(UUID.test(reference) || BY_DOCUMENT.test(reference));

class Superseded extends Error {}

/**
 * Balance tracker. Works out the balance sheet again after saving requests
 * and keeps a row each time the unexplained difference moves, with the
 * lines that moved and the actions saved since the previous check. It only
 * ever writes its own two tables (BalanceCheck, BalanceCheckState); every
 * other table is read only.
 */
@Injectable()
export class BalanceWatchService {
  private readonly logger = new Logger(BalanceWatchService.name);
  private running?: Promise<void>;
  private pending?: string;

  constructor(
    private prisma: PrismaService,
    private balanceSheet: BalanceSheetService,
  ) {}

  /**
   * A check after a saving request. Requests arriving while one runs share
   * one follow-up check, so a burst of saves costs two checks, not many.
   * Never throws: a failed check is retried by the next one.
   */
  request(trigger: string): Promise<void> {
    if (this.running) {
      this.pending = trigger;
      return this.running;
    }
    const run = async () => {
      let next: string | undefined = trigger;
      while (next) {
        this.pending = undefined;
        try {
          await this.checkNow(next);
        } catch (error) {
          this.logger.warn(`Balance check failed: ${String(error)}`);
        }
        next = this.pending;
      }
    };
    this.running = run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async checkNow(trigger: string) {
    const startedAt = new Date();
    const summary = await this.balanceSheet.getSummary();
    await this.record(summary, trigger, startedAt);
  }

  /** Stores the check made from this summary. Safe to call from any request. */
  async record(
    summary: BalanceSheetResponse,
    trigger: string,
    startedAt: Date,
  ): Promise<void> {
    try {
      await this.recordOrThrow(summary, trigger, startedAt);
    } catch (error) {
      if (error instanceof Superseded) return;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        return; // another check started tracking at the same moment
      throw error;
    }
  }

  private async recordOrThrow(
    summary: BalanceSheetResponse,
    trigger: string,
    startedAt: Date,
  ) {
    const lines = balanceLines(summary);
    const unexplained = new Prisma.Decimal(
      summary.reconciliation.unexplainedDifference,
    );
    const recentIds = (
      await this.prisma.activityLog.findMany({
        where: {
          createdAt: {
            gt: new Date(startedAt.getTime() - OVERLAP_MS),
            lte: startedAt,
          },
        },
        select: { id: true },
      })
    ).map((a) => a.id);

    const state = await this.prisma.balanceCheckState.findUnique({
      where: { id: STATE_ID },
    });
    if (!state) {
      await this.prisma.$transaction([
        this.prisma.balanceCheckState.create({
          data: {
            id: STATE_ID,
            checkedAt: new Date(),
            windowTo: startedAt,
            unexplained,
            lines,
            recentIds,
          },
        }),
        this.prisma.balanceCheck.create({
          data: {
            kind: BalanceCheckKind.BASELINE,
            windowTo: startedAt,
            unexplained,
            lines,
            trigger,
          },
        }),
      ]);
      return;
    }
    // A check that started later has already been stored.
    if (startedAt <= state.windowTo) return;

    const actions = await this.prisma.activityLog.findMany({
      where: {
        createdAt: {
          gt: new Date(state.windowTo.getTime() - OVERLAP_MS),
          lte: startedAt,
        },
        id: { notIn: state.recentIds },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    const change = unexplained.sub(state.unexplained);

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.balanceCheckState.updateMany({
        where: { id: STATE_ID, version: state.version },
        data: {
          version: { increment: 1 },
          checkedAt: new Date(),
          windowTo: startedAt,
          unexplained,
          lines,
          recentIds,
        },
      });
      if (updated.count !== 1) throw new Superseded();
      if (change.abs().lt(TOLERANCE)) return;
      await tx.balanceCheck.create({
        data: {
          kind: BalanceCheckKind.CHANGE,
          windowFrom: state.windowTo,
          windowTo: startedAt,
          previousUnexplained: state.unexplained,
          unexplained,
          change,
          lines,
          lineChanges: diffLines(state.lines, lines),
          activityIds: actions.slice(-MAX_IDS).map((a) => a.id),
          activityCount: actions.length,
          trigger,
        },
      });
    });
  }

  /** What the balance sheet shows under "How the difference happened". */
  async history() {
    const [state, baseline, checks] = await Promise.all([
      this.prisma.balanceCheckState.findUnique({ where: { id: STATE_ID } }),
      this.prisma.balanceCheck.findFirst({
        where: { kind: BalanceCheckKind.BASELINE },
        orderBy: { checkedAt: 'asc' },
      }),
      this.prisma.balanceCheck.findMany({
        where: { kind: BalanceCheckKind.CHANGE },
        orderBy: { checkedAt: 'desc' },
        take: 100,
      }),
    ]);

    const ids = [...new Set(checks.flatMap((c) => c.activityIds))];
    const entries = ids.length
      ? await this.prisma.activityLog.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            action: true,
            details: true,
            targetId: true,
            createdAt: true,
            admin: { select: { name: true } },
          },
        })
      : [];
    const entryById = new Map(entries.map((e) => [e.id, e]));

    const events = checks.map((c) => ({
      id: c.id,
      checkedAt: c.checkedAt.toISOString(),
      windowFrom: c.windowFrom?.toISOString() ?? null,
      windowTo: c.windowTo.toISOString(),
      from: (c.previousUnexplained ?? new Prisma.Decimal(0)).toFixed(2),
      to: c.unexplained.toFixed(2),
      change: c.change.toFixed(2),
      lineChanges: (c.lineChanges ?? {}) as BalanceLines,
      trigger: c.trigger,
      activityCount: c.activityCount,
      actions: c.activityIds
        .map((id) => entryById.get(id))
        .filter((e): e is NonNullable<typeof e> => !!e)
        .map((e) => ({
          id: e.id,
          action: e.action,
          details: e.details,
          targetId: e.targetId,
          createdAt: e.createdAt.toISOString(),
          adminName: e.admin?.name ?? null,
        })),
    }));

    const cutoff = baseline?.windowTo ?? new Date();
    const [beforeTracking, productGaps] = await Promise.all([
      this.handAdjustmentsBefore(cutoff),
      this.productGaps(),
    ]);
    const baselineUnexplained = baseline?.unexplained ?? null;
    const traced = beforeTracking.reduce((sum, i) => sum + i.cents, 0);

    return {
      trackingSince: baseline?.windowTo.toISOString() ?? null,
      lastCheckedAt: state?.checkedAt.toISOString() ?? null,
      unexplained: state?.unexplained.toFixed(2) ?? null,
      baselineUnexplained: baselineUnexplained?.toFixed(2) ?? null,
      events,
      beforeTracking: {
        cutoff: cutoff.toISOString(),
        total: (traced / 100).toFixed(2),
        // At tracking start, the part the stock history cannot explain.
        untraced:
          baselineUnexplained === null
            ? null
            : ((toCents(baselineUnexplained) - traced) / 100).toFixed(2),
        steps: foldNetZero(beforeTracking, (i) => i.cents).map((step) =>
          step.kind === 'item'
            ? {
                kind: 'item' as const,
                ...present(step.item),
                from: (step.before / 100).toFixed(2),
                to: (step.after / 100).toFixed(2),
              }
            : {
                kind: 'group' as const,
                at: (step.at / 100).toFixed(2),
                count: step.items.length,
                firstAt: step.items[0].at.toISOString(),
                lastAt: step.items[step.items.length - 1].at.toISOString(),
                items: step.items.map(present),
              },
        ),
      },
      productGaps,
    };
  }

  /**
   * Stock added or removed by hand (Adjust stock, or opening stock on a new
   * product) before tracking started: no bill, payment or profit stands
   * behind it, so each one moves the balance sheet by units × cost price.
   * Rebuilt from the stock log; the activity entry of the same save is
   * attached when there is one (early adjustments were not logged).
   */
  private async handAdjustmentsBefore(cutoff: Date) {
    const [logs, acts] = await Promise.all([
      this.prisma.inventoryLog.findMany({
        where: { type: InventoryLogType.ADJUSTMENT, createdAt: { lt: cutoff } },
        include: { product: { select: { name: true, costPrice: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.activityLog.findMany({
        where: {
          action: { in: ['ADJUSTED_INVENTORY', 'CREATED_PRODUCT'] },
          createdAt: { lt: new Date(cutoff.getTime() + SAME_SAVE_MS) },
        },
        select: {
          id: true,
          action: true,
          targetId: true,
          details: true,
          createdAt: true,
          admin: { select: { name: true } },
        },
      }),
    ]);
    const used = new Set<string>();
    const items: {
      at: Date;
      productId: string;
      productName: string;
      units: number;
      costPrice: Prisma.Decimal;
      cents: number;
      reason: string | null;
      activityId: string | null;
      adminName: string | null;
      details: string | null;
    }[] = [];
    for (const log of logs) {
      if (!isByHand(log.reference)) continue;
      const opening = log.reference === 'Opening stock';
      let best: (typeof acts)[number] | undefined;
      for (const a of acts) {
        if (used.has(a.id) || a.targetId !== log.productId) continue;
        if ((a.action === 'CREATED_PRODUCT') !== opening) continue;
        const gap = Math.abs(a.createdAt.getTime() - log.createdAt.getTime());
        if (gap > SAME_SAVE_MS) continue;
        if (
          !best ||
          gap < Math.abs(best.createdAt.getTime() - log.createdAt.getTime())
        )
          best = a;
      }
      if (best) used.add(best.id);
      const units = log.quantityIn - log.quantityOut;
      if (units === 0) continue;
      items.push({
        at: log.createdAt,
        productId: log.productId,
        productName: log.product.name,
        units,
        costPrice: log.product.costPrice,
        cents: units * toCents(log.product.costPrice),
        reason: log.reference,
        activityId: best?.id ?? null,
        adminName: best?.admin?.name ?? null,
        details: best?.details ?? null,
      });
    }
    return items;
  }

  /**
   * Products whose units don't add up: what came in from suppliers against
   * what is on the shelf, sold, on open orders or taken back. Any gap moves
   * the balance sheet by units × cost price. Read only.
   */
  private async productGaps() {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        name: string;
        costPrice: Prisma.Decimal;
        came: number;
        accounted: number;
      }[]
    >`
      SELECT p.id, p.name, p."costPrice",
        (COALESCE((SELECT SUM(quantity) FROM "PurchaseItem" WHERE "productId" = p.id), 0)
         - COALESCE((SELECT SUM(quantity) FROM "PurchaseReturnItem" WHERE "productId" = p.id), 0)
         + COALESCE((SELECT SUM(quantity) FROM "PurchaseReturnReplacementItem" WHERE "productId" = p.id), 0))::int AS came,
        (p."currentStock"
         + COALESCE((SELECT SUM(oi.quantity) FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
                     WHERE oi."productId" = p.id AND o.status IN ('COMPLETED', 'APPROVED', 'PACKED', 'DELIVERED')), 0)
         - COALESCE((SELECT SUM(si.quantity) FROM "SalesReturnItem" si JOIN "SalesReturn" s ON s.id = si."salesReturnId"
                     JOIN "Order" o ON o.id = s."orderId"
                     WHERE si."productId" = p.id AND o.status = 'COMPLETED'), 0))::int AS accounted
      FROM "Product" p
    `;
    return rows
      .map((r) => {
        // More on the shelf (or sold) than came in: positive, like a gain.
        const units = Number(r.accounted) - Number(r.came);
        return {
          productId: r.id,
          productName: r.name,
          costPrice: new Prisma.Decimal(r.costPrice).toFixed(2),
          units,
          value: new Prisma.Decimal(r.costPrice).mul(units).toFixed(2),
        };
      })
      .filter((g) => g.units !== 0)
      .sort((a, b) => Math.abs(Number(b.value)) - Math.abs(Number(a.value)));
  }
}

function present(i: {
  at: Date;
  productId: string;
  productName: string;
  units: number;
  costPrice: Prisma.Decimal;
  cents: number;
  reason: string | null;
  activityId: string | null;
  adminName: string | null;
  details: string | null;
}) {
  return {
    at: i.at.toISOString(),
    productId: i.productId,
    productName: i.productName,
    units: i.units,
    costPrice: i.costPrice.toFixed(2),
    value: (i.cents / 100).toFixed(2),
    reason: i.reason,
    activityId: i.activityId,
    adminName: i.adminName,
    details: i.details,
  };
}
