import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { MailerService } from '../mailer/mailer.service';
import { PrismaService } from '../prisma/prisma.service';
import { DealersService } from './dealers.service';

describe('DealersService financial history protection', () => {
  const dealerId = 'dealer-1';
  const adminId = 'admin-1';
  const password = 'test-password';

  async function setup() {
    const tx = {
      dealer: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ outstandingBalance: new Prisma.Decimal(0) }),
      },
      order: { count: jest.fn().mockResolvedValue(0) },
      invoice: { count: jest.fn().mockResolvedValue(0) },
      payment: { count: jest.fn().mockResolvedValue(0) },
      salesReturn: { count: jest.fn().mockResolvedValue(0) },
      refund: { count: jest.fn().mockResolvedValue(0) },
      dealerCreditUse: { count: jest.fn().mockResolvedValue(0) },
      paymentRevision: { count: jest.fn().mockResolvedValue(0) },
    };
    const admin = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ password: await bcrypt.hash(password, 4) }),
    };
    const transaction = jest.fn(
      (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    );
    const audit = { log: jest.fn() };
    const service = new DealersService(
      { admin, $transaction: transaction } as unknown as PrismaService,
      audit as unknown as ActivityLogService,
      {} as MailerService,
    );
    return { tx, audit, service, transaction };
  }

  it.each([
    'order',
    'invoice',
    'payment',
    'salesReturn',
    'refund',
    'dealerCreditUse',
    'paymentRevision',
  ] as const)(
    'rejects existing %s records without writing an audit success',
    async (model) => {
      const { tx, audit, service } = await setup();
      tx[model].count.mockResolvedValueOnce(1);
      await expect(
        service.clearDealerData(dealerId, adminId, password),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it('rejects an unexplained dealer balance', async () => {
    const { tx, service } = await setup();
    tx.dealer.findUnique.mockResolvedValueOnce({
      outstandingBalance: new Prisma.Decimal(-5),
    });
    await expect(
      service.clearDealerData(dealerId, adminId, password),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires a correct password before inspecting transactions', async () => {
    const { transaction, service } = await setup();
    await expect(
      service.clearDealerData(dealerId, adminId, 'wrong'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('records only an audit event for an empty account', async () => {
    const { tx, audit, service } = await setup();
    await expect(
      service.clearDealerData(dealerId, adminId, password),
    ).resolves.toEqual({
      message: 'No transactions to clear',
      orders: 0,
      invoices: 0,
      payments: 0,
      salesReturns: 0,
    });
    expect(audit.log).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: 'CONFIRMED_EMPTY_DEALER_DATA',
        targetId: dealerId,
      }),
    );
  });
});
