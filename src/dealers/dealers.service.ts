import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AccountStatus, OrderStatus, Prisma, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { MailerService } from '../mailer/mailer.service';
import { CreateDealerDto } from './dto/create-dealer.dto';
import { UpdateDealerDto } from './dto/update-dealer.dto';
import { QueryDealerDto } from './dto/query-dealer.dto';
import { paginate } from '../common/utils/paginate';
import { generateTempPassword } from '../common/utils/generate-password';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';
import { isForeignKeyViolation } from '../common/utils/prisma-errors';

// Invoiced but not yet completed. outstandingBalance only picks an invoice up
// at COMPLETED, while payments count the moment they're recorded — so a
// dealer who pays before completion would otherwise look like they hold the
// whole payment as credit. These are added back for the balance shown.
const BILLED_NOT_COMPLETED: OrderStatus[] = [
  OrderStatus.APPROVED,
  OrderStatus.PACKED,
  OrderStatus.DELIVERED,
];
const ZERO = new Prisma.Decimal(0);

const PASSWORD_SALT_ROUNDS = 10;

@Injectable()
export class DealersService {
  constructor(
    private prisma: PrismaService,
    private activityLogService: ActivityLogService,
    private mailer: MailerService,
  ) {}

  async create(dto: CreateDealerDto, adminId: string) {
    const existingUsername = await this.prisma.dealer.findUnique({
      where: { username: dto.username },
    });
    if (existingUsername)
      throw new ConflictException('Username already in use');

    if (dto.email) {
      const existingEmail = await this.prisma.dealer.findUnique({
        where: { email: dto.email },
      });
      if (existingEmail) throw new ConflictException('Email already in use');
    }

    const tempPassword = dto.password ?? generateTempPassword();
    const hashed = await bcrypt.hash(tempPassword, PASSWORD_SALT_ROUNDS);

    const dealer = await this.prisma.$transaction(async (tx) => {
      const created = await tx.dealer.create({
        data: {
          businessName: dto.businessName,
          ownerName: dto.ownerName,
          phone: dto.phone,
          email: dto.email,
          address: dto.address,
          district: dto.district,
          username: dto.username,
          password: hashed,
          creditLimit: dto.creditLimit ?? 0,
          unlimitedCredit: dto.unlimitedCredit ?? false,
          status: dto.status ?? AccountStatus.ACTIVE,
        },
        omit: { password: true },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: 'CREATED_DEALER',
        targetId: created.id,
        details: `Created dealer ${created.businessName} (${created.username})`,
      });

      return created;
    }, TRANSACTION_OPTIONS);

    if (dealer.email) {
      await this.mailer.notifyDealerWelcome(
        dealer.email,
        dealer.businessName,
        dealer.username,
        tempPassword,
      );
    }

    return {
      dealer,
      temporaryPassword: dto.password ? undefined : tempPassword,
    };
  }

  async findAll(query: QueryDealerDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.DealerWhereInput = {
      status: query.status,
      ...(query.search && {
        OR: [
          { businessName: { contains: query.search, mode: 'insensitive' } },
          { ownerName: { contains: query.search, mode: 'insensitive' } },
          { phone: { contains: query.search, mode: 'insensitive' } },
          { username: { contains: query.search, mode: 'insensitive' } },
        ],
      }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.dealer.findMany({
        where,
        omit: { password: true },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.dealer.count({ where }),
    ]);

    const pending = await this.pendingInvoiceTotals(data.map((d) => d.id));
    const rows = data.map((dealer) => {
      const pendingInvoices = pending.get(dealer.id) ?? ZERO;
      return {
        ...dealer,
        pendingInvoices,
        balance: dealer.outstandingBalance.add(pendingInvoices),
      };
    });
    return {
      ...paginate(rows, total, page, limit),
      totals: await this.balanceTotals(),
    };
  }

  /** Per dealer: invoice totals of orders billed but not yet completed. */
  private async pendingInvoiceTotals(dealerIds: string[]) {
    if (dealerIds.length === 0) return new Map<string, Prisma.Decimal>();
    const sums = await this.prisma.order.groupBy({
      by: ['dealerId'],
      where: {
        dealerId: { in: dealerIds },
        status: { in: BILLED_NOT_COMPLETED },
      },
      _sum: { totalAmount: true },
    });
    return new Map(sums.map((s) => [s.dealerId, s._sum.totalAmount ?? ZERO]));
  }

  /** Across every dealer: what is owed to us, and what we hold as their credit. */
  private async balanceTotals() {
    const [row] = await this.prisma.$queryRaw<
      { owed: Prisma.Decimal | null; credit: Prisma.Decimal | null }[]
    >`
      SELECT SUM(GREATEST(b, 0)) AS owed, SUM(GREATEST(-b, 0)) AS credit FROM (
        SELECT d."outstandingBalance" + COALESCE((
          SELECT SUM(o."totalAmount") FROM "Order" o
          WHERE o."dealerId" = d.id AND o.status::text = ANY(${BILLED_NOT_COMPLETED}::text[])
        ), 0) AS b
        FROM "Dealer" d
      ) t`;
    return { owed: row?.owed ?? ZERO, credit: row?.credit ?? ZERO };
  }

  async findOne(id: string) {
    const dealer = await this.prisma.dealer.findUnique({
      where: { id },
      omit: { password: true },
    });
    if (!dealer) throw new NotFoundException('Dealer not found');

    const [totalOrders, completedOrdersAgg, totalInvoices] =
      await this.prisma.$transaction([
        this.prisma.order.count({ where: { dealerId: id } }),
        this.prisma.order.aggregate({
          where: { dealerId: id, status: OrderStatus.COMPLETED },
          _sum: { totalAmount: true },
        }),
        this.prisma.invoice.count({ where: { dealerId: id } }),
      ]);

    const pendingInvoices =
      (await this.pendingInvoiceTotals([id])).get(id) ?? ZERO;
    return {
      ...dealer,
      pendingInvoices,
      balance: dealer.outstandingBalance.add(pendingInvoices),
      summary: {
        totalOrders,
        totalInvoices,
        lifetimeCompletedValue: completedOrdersAgg._sum.totalAmount ?? 0,
      },
    };
  }

  async update(id: string, dto: UpdateDealerDto, adminId: string) {
    await this.findOne(id);

    if (dto.username) {
      const existing = await this.prisma.dealer.findUnique({
        where: { username: dto.username },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Username already in use');
    }

    if (dto.email) {
      const existingEmail = await this.prisma.dealer.findUnique({
        where: { email: dto.email },
      });
      if (existingEmail && existingEmail.id !== id)
        throw new ConflictException('Email already in use');
    }

    const data: Prisma.DealerUpdateInput = {
      businessName: dto.businessName,
      ownerName: dto.ownerName,
      phone: dto.phone,
      email: dto.email,
      address: dto.address,
      district: dto.district,
      username: dto.username,
      creditLimit: dto.creditLimit,
      unlimitedCredit: dto.unlimitedCredit,
      status: dto.status,
    };

    if (dto.password) {
      data.password = await bcrypt.hash(dto.password, PASSWORD_SALT_ROUNDS);
    }

    return this.prisma.$transaction(async (tx) => {
      const dealer = await tx.dealer.update({
        where: { id },
        data,
        omit: { password: true },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: 'UPDATED_DEALER',
        targetId: dealer.id,
        details: `Updated dealer ${dealer.businessName}`,
      });

      return dealer;
    }, TRANSACTION_OPTIONS);
  }

  async resetPassword(id: string, adminId: string) {
    const dealer = await this.findOne(id);

    const temporaryPassword = generateTempPassword();
    const hashed = await bcrypt.hash(temporaryPassword, PASSWORD_SALT_ROUNDS);

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.dealer.update({
        where: { id },
        data: { password: hashed },
        omit: { password: true },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: 'RESET_DEALER_PASSWORD',
        targetId: result.id,
        details: `Reset password for dealer ${result.businessName} (${result.username})`,
      });

      return result;
    }, TRANSACTION_OPTIONS);

    if (dealer.email) {
      await this.mailer.notifyDealerPasswordReset(
        dealer.email,
        updated.businessName,
        updated.username,
        temporaryPassword,
      );
    }

    return { dealer: updated, temporaryPassword };
  }

  async remove(id: string, adminId: string) {
    const dealer = await this.findOne(id);

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.refreshToken.deleteMany({
          where: { userId: id, role: Role.DEALER },
        });

        await tx.dealer.delete({ where: { id } });

        await this.activityLogService.log(tx, {
          adminId,
          action: 'DELETED_DEALER',
          targetId: id,
          details: `Deleted dealer ${dealer.businessName} (${dealer.username})`,
        });
      }, TRANSACTION_OPTIONS);
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new ConflictException(
          'This dealer has orders, invoices, payments, or return records and cannot be deleted. Deactivate it instead.',
        );
      }
      throw error;
    }

    return { message: 'Dealer deleted' };
  }

  /** Only an empty account can pass this check. Posted records need dated corrections. */
  async clearDealerData(id: string, adminId: string, password: string) {
    const admin = await this.prisma.admin.findUnique({
      where: { id: adminId },
    });
    if (!admin) throw new NotFoundException('Admin not found');
    if (!(await bcrypt.compare(password, admin.password))) {
      throw new UnauthorizedException('Incorrect password');
    }

    return this.prisma.$transaction(
      async (tx) => {
        const dealer = await tx.dealer.findUnique({ where: { id } });
        if (!dealer) throw new NotFoundException('Dealer not found');

        const [
          orders,
          invoices,
          payments,
          salesReturns,
          refunds,
          walletUses,
          revisions,
        ] = await Promise.all([
          tx.order.count({ where: { dealerId: id } }),
          tx.invoice.count({ where: { dealerId: id } }),
          tx.payment.count({ where: { dealerId: id } }),
          tx.salesReturn.count({ where: { dealerId: id } }),
          tx.refund.count({ where: { dealerId: id } }),
          tx.dealerCreditUse.count({ where: { dealerId: id } }),
          tx.paymentRevision.count({
            where: { snapshot: { path: ['dealerId'], equals: id } },
          }),
        ]);

        if (
          orders ||
          invoices ||
          payments ||
          salesReturns ||
          refunds ||
          walletUses ||
          revisions ||
          !dealer.outstandingBalance.isZero()
        ) {
          throw new ConflictException(
            'This customer has transaction history or a balance. Keep the original records and use the relevant correction or reversal workflow.',
          );
        }

        await this.activityLogService.log(tx, {
          adminId,
          action: 'CONFIRMED_EMPTY_DEALER_DATA',
          targetId: id,
          details: 'Confirmed the customer has no transactions to clear',
        });

        return {
          message: 'No transactions to clear',
          orders,
          invoices,
          payments,
          salesReturns,
        };
      },
      {
        ...TRANSACTION_OPTIONS,
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      },
    );
  }

  async setStatus(id: string, status: AccountStatus, adminId: string) {
    await this.findOne(id);

    return this.prisma.$transaction(async (tx) => {
      const dealer = await tx.dealer.update({
        where: { id },
        data: { status },
        omit: { password: true },
      });

      await this.activityLogService.log(tx, {
        adminId,
        action: `DEALER_${status}`,
        targetId: dealer.id,
        details: `Dealer ${dealer.businessName} set to ${status}`,
      });

      return dealer;
    }, TRANSACTION_OPTIONS);
  }
}
