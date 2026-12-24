import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { QueryExpensesDto } from './dto/query-expenses.dto';
import { paginate } from '../common/utils/paginate';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';
import { assertNotFutureBusinessDate } from '../common/utils/business-date';
import { recordLedgerRevision } from '../common/utils/ledger-revision';
import {
  businessDateRange,
  startOfBusinessMonth,
} from '../common/utils/business-date';

@Injectable()
export class ExpensesService {
  constructor(
    private prisma: PrismaService,
    private activityLogService: ActivityLogService,
  ) {}

  create(dto: CreateExpenseDto, adminId: string) {
    assertNotFutureBusinessDate(dto.expenseDate, 'Expense date');
    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.create({
        data: {
          description: dto.description,
          amount: dto.amount,
          expenseDate: new Date(dto.expenseDate),
          remarks: dto.remarks,
        },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: 'RECORDED_EXPENSE',
        targetId: expense.id,
        details: `Recorded expense "${expense.description}" of ${expense.amount.toString()}`,
      });

      return expense;
    }, TRANSACTION_OPTIONS);
  }

  async findAll(query: QueryExpensesDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    // Scope: search and dates; the kind filter narrows the rows, not the totals.
    const term = query.search?.trim();
    const scope: Prisma.ExpenseWhereInput = {
      ...(term && {
        OR: [
          { description: { contains: term, mode: 'insensitive' } },
          { remarks: { contains: term, mode: 'insensitive' } },
        ],
      }),
      ...((query.dateFrom || query.dateTo) && {
        expenseDate: businessDateRange(query.dateFrom, query.dateTo),
      }),
      ...(query.category?.trim() && {
        description: { contains: query.category.trim(), mode: 'insensitive' },
      }),
    };
    const commission: Prisma.ExpenseWhereInput = {
      representativeSettlement: { isNot: null },
    };
    const where: Prisma.ExpenseWhereInput = {
      AND: [
        scope,
        ...(query.kind === 'COMMISSION' ? [commission] : []),
        ...(query.kind === 'OTHER'
          ? [{ representativeSettlement: { is: null } }]
          : []),
      ],
    };
    const thisMonth = { gte: startOfBusinessMonth(new Date(), 0) };
    const lastMonth = {
      gte: startOfBusinessMonth(new Date(), -1),
      lt: startOfBusinessMonth(new Date(), 0),
    };

    const [data, total, all, payouts, month, previous] =
      await this.prisma.$transaction([
        this.prisma.expense.findMany({
          where,
          include: {
            representativeSettlement: {
              select: { id: true, settlementNumber: true, status: true },
            },
          },
          orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.expense.count({ where }),
        this.prisma.expense.aggregate({
          where: scope,
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.expense.aggregate({
          where: { AND: [scope, commission] },
          _sum: { amount: true },
          _count: { _all: true },
        }),
        // Calendar months ignore the date filter: they answer "how is this month going".
        this.prisma.expense.aggregate({
          where: { expenseDate: thisMonth },
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.expense.aggregate({
          where: { expenseDate: lastMonth },
          _sum: { amount: true },
        }),
      ]);

    const zero = new Prisma.Decimal(0);
    return {
      ...paginate(data, total, page, limit),
      summary: {
        total: { count: all._count._all, amount: all._sum.amount ?? zero },
        commission: {
          count: payouts._count._all,
          amount: payouts._sum.amount ?? zero,
        },
        thisMonth: {
          count: month._count._all,
          amount: month._sum.amount ?? zero,
        },
        lastMonth: previous._sum.amount ?? zero,
      },
    };
  }

  /**
   * Saved expense types with how many expenses match each (description
   * contains the name, case ignored). Commission payouts are left out.
   */
  async categories() {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        name: string;
        count: number;
        amount: Prisma.Decimal | null;
        lastUsed: Date | null;
      }[]
    >`
      SELECT c.id, c.name,
             COUNT(e.id)::int AS count,
             SUM(e.amount) AS amount,
             MAX(e."expenseDate") AS "lastUsed"
      FROM "ExpenseCategory" c
      LEFT JOIN "Expense" e
        ON e.description ILIKE '%' || replace(replace(c.name, '%', '\\%'), '_', '\\_') || '%'
       AND NOT EXISTS (SELECT 1 FROM "RepresentativeSettlement" s WHERE s."expenseId" = e.id)
      GROUP BY c.id, c.name
      ORDER BY COUNT(e.id) DESC, c.name ASC`;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      count: r.count,
      amount: r.amount ?? new Prisma.Decimal(0),
      lastUsed: r.lastUsed,
    }));
  }

  async createCategory(name: string, adminId: string) {
    const clean = name.trim().replace(/\s+/g, ' ');
    const key = clean.toLowerCase();
    const existing = await this.prisma.expenseCategory.findUnique({
      where: { key },
    });
    if (existing) return existing;
    return this.prisma.expenseCategory.create({
      data: { name: clean, key, createdByAdminId: adminId },
    });
  }

  /** Removes the chip only; expenses are never touched. */
  async deleteCategory(id: string) {
    const existing = await this.prisma.expenseCategory.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Expense type not found');
    await this.prisma.expenseCategory.delete({ where: { id } });
    return { id };
  }

  async findOne(id: string) {
    const expense = await this.prisma.expense.findUnique({
      where: { id },
      include: {
        representativeSettlement: {
          select: { id: true, settlementNumber: true, status: true },
        },
      },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    return expense;
  }

  /**
   * An expense created by paying a commission settlement *is* that payout:
   * editing or deleting it would change Liquid Cash while the settlement
   * stays PAID (LC-07). It's corrected only by reversing the settlement's
   * payment, which keeps the expense and posts an offsetting adjustment.
   */
  private assertNotSettlementPayout(expense: {
    representativeSettlement: { settlementNumber: string } | null;
  }) {
    if (expense.representativeSettlement) {
      throw new BadRequestException(
        `This expense is the payout of commission settlement ${expense.representativeSettlement.settlementNumber} and can't be edited or deleted. Reverse the settlement's payment instead.`,
      );
    }
  }

  async update(id: string, dto: UpdateExpenseDto, adminId: string) {
    const existing = await this.findOne(id);
    this.assertNotSettlementPayout(existing);
    if (dto.expenseDate) {
      assertNotFutureBusinessDate(dto.expenseDate, 'Expense date');
    }

    return this.prisma.$transaction(async (tx) => {
      await this.assertUnlinked(tx, id);
      await recordLedgerRevision(tx, 'EXPENSE', existing, 'UPDATED', adminId);

      const expense = await tx.expense.update({
        where: { id },
        data: {
          description: dto.description,
          amount: dto.amount,
          expenseDate: dto.expenseDate ? new Date(dto.expenseDate) : undefined,
          remarks: dto.remarks,
        },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: 'UPDATED_EXPENSE',
        targetId: expense.id,
        details: `Updated expense "${expense.description}": ${existing.amount.toString()} -> ${expense.amount.toString()}`,
      });

      return expense;
    }, TRANSACTION_OPTIONS);
  }

  async remove(id: string, adminId: string) {
    const expense = await this.findOne(id);
    this.assertNotSettlementPayout(expense);

    return this.prisma.$transaction(async (tx) => {
      await this.assertUnlinked(tx, id);
      await recordLedgerRevision(tx, 'EXPENSE', expense, 'DELETED', adminId);
      const deleted = await tx.expense.deleteMany({ where: { id } });
      if (deleted.count === 0) {
        throw new ConflictException('This expense was already deleted');
      }

      await this.activityLogService.log(tx, {
        adminId,
        action: 'DELETED_EXPENSE',
        targetId: id,
        details: `Deleted expense "${expense.description}" of ${expense.amount.toString()}`,
      });

      return { message: 'Expense deleted' };
    }, TRANSACTION_OPTIONS);
  }

  private async assertUnlinked(
    tx: Prisma.TransactionClient,
    expenseId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM "Expense" WHERE id = ${expenseId} FOR UPDATE`;
    const link = await tx.representativeSettlement.findUnique({
      where: { expenseId },
      select: { settlementNumber: true },
    });
    this.assertNotSettlementPayout({ representativeSettlement: link });
  }
}
