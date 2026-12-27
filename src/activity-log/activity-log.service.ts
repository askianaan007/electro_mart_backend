import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { QueryActivityLogDto } from './dto/query-activity-log.dto';
import { paginate } from '../common/utils/paginate';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';
import {
  businessDateRange,
  businessToday,
  startOfBusinessDay,
} from '../common/utils/business-date';
import {
  ActivityTarget,
  idsInText,
  resolveActivityTargets,
} from './activity-targets';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Serial events saved with an entry sit within this of it (same transaction). */
const SAME_SAVE_MS = 2 * 60 * 1000;

/** A serial an entry changed, rebuilt from the serial's own history. */
export interface ActivitySerialChange {
  unitId: string;
  serialNumber: string;
  productName: string;
  /** ProductUnitEventType, e.g. ASSIGNED_TO_ORDER or UNASSIGNED_FROM_ORDER. */
  change: string;
  /** First registered in the same save. */
  newlyRegistered: boolean;
}
const ADMIN_SELECT = { select: { id: true, name: true, email: true } };

type TransactionClient = Prisma.TransactionClient;

@Injectable()
export class ActivityLogService {
  constructor(private prisma: PrismaService) {}

  log(
    tx: TransactionClient,
    params: {
      adminId: string;
      action: string;
      targetId?: string;
      details?: string;
    },
  ) {
    return tx.activityLog.create({ data: params });
  }

  async findAll(query: QueryActivityLogDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const actions = query.action?.split(',').filter(Boolean);
    const search = query.search?.trim();

    const where: Prisma.ActivityLogWhereInput = {
      ...(actions &&
        actions.length > 0 && {
          action: actions.length === 1 ? actions[0] : { in: actions },
        }),
      ...(query.adminId && { adminId: query.adminId }),
      ...((query.dateFrom || query.dateTo) && {
        createdAt: businessDateRange(query.dateFrom, query.dateTo),
      }),
      ...(search && {
        OR: [
          { details: { contains: search, mode: 'insensitive' } },
          {
            action: {
              contains: search.replace(/\s+/g, '_'),
              mode: 'insensitive',
            },
          },
          { admin: { name: { contains: search, mode: 'insensitive' } } },
          ...(/^[0-9a-f-]{36}$/i.test(search)
            ? [{ targetId: search.toLowerCase() }]
            : []),
        ],
      }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.activityLog.findMany({
        where,
        include: { admin: ADMIN_SELECT },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.activityLog.count({ where }),
    ]);

    return paginate(await this.withTargets(data), total, page, limit);
  }

  /**
   * One entry with what it points at, and the other entries about the same
   * record, newest first, so its whole story reads in one place.
   */
  async findOne(id: string) {
    const log = await this.prisma.activityLog.findUnique({
      where: { id },
      include: { admin: ADMIN_SELECT },
    });
    if (!log) throw new NotFoundException('Activity entry not found');
    const history = log.targetId
      ? await this.prisma.activityLog.findMany({
          where: { targetId: log.targetId },
          include: { admin: ADMIN_SELECT },
          orderBy: { createdAt: 'desc' },
          take: 30,
        })
      : [];
    const [entry] = await this.withTargets([log]);
    const historyTotal = log.targetId
      ? await this.prisma.activityLog.count({
          where: { targetId: log.targetId },
        })
      : 0;
    const serials = await this.serialChanges(log);
    return { ...entry, history, historyTotal, serials };
  }

  /**
   * Which serials an entry moved. Older entries only saved counts, but every
   * serial change also writes its own event (same admin, same record, same
   * transaction), so those events name them. An event belongs to the entry
   * on that record closest to it in time, so two saves a minute apart don't
   * share serials.
   */
  private async serialChanges(log: {
    id: string;
    adminId: string;
    targetId: string | null;
    createdAt: Date;
  }): Promise<ActivitySerialChange[]> {
    if (!log.targetId) return [];
    const from = new Date(log.createdAt.getTime() - SAME_SAVE_MS);
    const to = new Date(log.createdAt.getTime() + SAME_SAVE_MS);
    const events = await this.prisma.productUnitEvent.findMany({
      where: {
        adminId: log.adminId,
        createdAt: { gte: from, lte: to },
        OR: [{ documentId: log.targetId }, { unitId: log.targetId }],
        type: { not: 'REGISTERED' },
      },
      select: {
        unitId: true,
        type: true,
        createdAt: true,
        unit: {
          select: { serialNumber: true, product: { select: { name: true } } },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    if (events.length === 0) return [];

    const neighbours = await this.prisma.activityLog.findMany({
      where: {
        targetId: log.targetId,
        adminId: log.adminId,
        createdAt: {
          gte: new Date(from.getTime() - SAME_SAVE_MS),
          lte: new Date(to.getTime() + SAME_SAVE_MS),
        },
      },
      select: { id: true, createdAt: true },
    });
    const nearest = (at: Date) =>
      neighbours.reduce((best, n) =>
        Math.abs(n.createdAt.getTime() - at.getTime()) <
        Math.abs(best.createdAt.getTime() - at.getTime())
          ? n
          : best,
      ).id;
    const mine = events.filter((e) => nearest(e.createdAt) === log.id);
    if (mine.length === 0) return [];

    const registered = await this.prisma.productUnitEvent.findMany({
      where: {
        unitId: { in: mine.map((e) => e.unitId) },
        type: 'REGISTERED',
        createdAt: { gte: from, lte: to },
      },
      select: { unitId: true },
    });
    const fresh = new Set(registered.map((r) => r.unitId));
    const seen = new Set<string>();
    const out: ActivitySerialChange[] = [];
    for (const e of mine) {
      const key = `${e.unitId}:${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        unitId: e.unitId,
        serialNumber: e.unit.serialNumber,
        productName: e.unit.product.name,
        change: e.type,
        newlyRegistered: fresh.has(e.unitId),
      });
    }
    return out;
  }

  /** Counts for the tiles: today, the last 7 days and everything. */
  async summary() {
    const todayStart = startOfBusinessDay(businessToday());
    const weekStart = new Date(todayStart.getTime() - 6 * DAY_MS);
    const [today, week, total, admins] = await this.prisma.$transaction([
      this.prisma.activityLog.count({
        where: { createdAt: { gte: todayStart } },
      }),
      this.prisma.activityLog.count({
        where: { createdAt: { gte: weekStart } },
      }),
      this.prisma.activityLog.count(),
      this.prisma.activityLog.groupBy({
        by: ['adminId'],
        where: { createdAt: { gte: weekStart } },
        orderBy: { adminId: 'asc' },
      }),
    ]);
    const removals = await this.prisma.activityLog.count({
      where: {
        createdAt: { gte: weekStart },
        OR: ['DELETED', 'REMOVED', 'REVERSED', 'CLEARED', 'UNDID'].map(
          (word) => ({ action: { contains: word } }),
        ),
      },
    });
    return { today, week, total, removals, activeAdmins: admins.length };
  }

  /** Every action that has been logged, with how often, for the filters. */
  async actions() {
    const rows = await this.prisma.activityLog.groupBy({
      by: ['action'],
      _count: { _all: true },
      orderBy: { action: 'asc' },
    });
    return rows.map((r) => ({ action: r.action, count: r._count._all }));
  }

  /** Adds `target` (what targetId is) and `mentions` (ids named in details). */
  private async withTargets<
    T extends { targetId: string | null; details: string | null },
  >(logs: T[]) {
    const mentioned = logs.map((log) => idsInText(log.details));
    const targets = await resolveActivityTargets(this.prisma, [
      ...logs.map((log) => log.targetId),
      ...mentioned.flat(),
    ]);
    return logs.map((log, i) => {
      const mentions: Record<string, ActivityTarget> = {};
      for (const id of mentioned[i]) {
        const target = targets.get(id);
        if (target && id !== log.targetId?.toLowerCase()) mentions[id] = target;
      }
      return {
        ...log,
        target: log.targetId
          ? (targets.get(log.targetId.toLowerCase()) ?? null)
          : null,
        mentions,
      };
    });
  }

  listAdmins() {
    return this.prisma.admin.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Wipes every existing entry, then writes one fresh entry recording the
   * clear itself (who did it and how many were removed) — so the audit
   * trail isn't left with zero evidence that a clear happened. Requires the
   * admin's own password, same as the dealer-data wipe — a bare valid
   * access token shouldn't be enough to erase the one record that would
   * reveal what was done with a stolen token.
   */
  async clearAll(adminId: string, password: string) {
    const admin = await this.prisma.admin.findUnique({
      where: { id: adminId },
    });
    if (!admin) throw new NotFoundException('Admin not found');
    const passwordValid = await bcrypt.compare(password, admin.password);
    if (!passwordValid) {
      throw new UnauthorizedException('Incorrect password');
    }

    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.activityLog.deleteMany({});
      await this.log(tx, {
        adminId,
        action: 'CLEARED_ACTIVITY_LOG',
        details: `Cleared ${count} activity log entr${count === 1 ? 'y' : 'ies'}`,
      });
      return { message: 'Activity log cleared', count };
    }, TRANSACTION_OPTIONS);
  }
}
