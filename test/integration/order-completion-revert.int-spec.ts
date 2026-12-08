/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- assertions read untyped JSON response bodies (supertest) */
import { createDealer, today } from '../support/fixtures';
import {
  createTestApp,
  resetWithAdmin,
  TestContext,
} from '../support/test-app';

describe('Reverting a mistaken order completion', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });
  beforeEach(async () => {
    await resetWithAdmin(ctx.prisma);
  });

  async function dealerWithCredit() {
    const dealer = await createDealer(ctx.prisma);
    await ctx.prisma.dealer.update({
      where: { id: dealer.id },
      data: { creditLimit: 1_000_000 },
    });
    return dealer;
  }

  async function completedOrder(dealerId: string) {
    const product = await ctx.prisma.product.create({
      data: {
        productCode: `REV-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: 'P',
        costPrice: 100,
        wholesalePrice: 200,
        currentStock: 50,
      },
    });
    const order = await ctx
      .post('/orders', {
        dealerId,
        items: [{ productId: product.id, quantity: 5 }],
      })
      .expect(201);
    await ctx.patch(`/orders/${order.body.id}/complete`).expect(200);
    const invoice = await ctx.prisma.invoice.findFirstOrThrow({
      where: { orderId: order.body.id },
    });
    return { orderId: order.body.id as string, invoice };
  }

  it('undoes the dealer balance increment and steps the order back to Delivered', async () => {
    const dealer = await dealerWithCredit();
    const before = await ctx.prisma.dealer.findUniqueOrThrow({
      where: { id: dealer.id },
    });
    const { orderId, invoice } = await completedOrder(dealer.id);
    const afterComplete = await ctx.prisma.dealer.findUniqueOrThrow({
      where: { id: dealer.id },
    });
    expect(afterComplete.outstandingBalance.toNumber()).toBe(
      before.outstandingBalance.toNumber() + invoice.grandTotal.toNumber(),
    );

    const reverted = await ctx
      .patch(`/orders/${orderId}/revert-completion`, {})
      .expect(200);
    expect(reverted.body.status).toBe('DELIVERED');
    expect(reverted.body.completedAt).toBeNull();

    const afterRevert = await ctx.prisma.dealer.findUniqueOrThrow({
      where: { id: dealer.id },
    });
    expect(afterRevert.outstandingBalance.toNumber()).toBe(
      before.outstandingBalance.toNumber(),
    );
  });

  it('refuses to revert an order that is not completed', async () => {
    const dealer = await dealerWithCredit();
    const product = await ctx.prisma.product.create({
      data: {
        productCode: `REV-NC-${Date.now()}`,
        name: 'P',
        costPrice: 100,
        wholesalePrice: 200,
        currentStock: 50,
      },
    });
    const order = await ctx
      .post('/orders', {
        dealerId: dealer.id,
        items: [{ productId: product.id, quantity: 5 }],
      })
      .expect(201);
    await ctx
      .patch(`/orders/${order.body.id}/revert-completion`, {})
      .expect(400);
  });

  it('refuses to revert once a payment has been recorded against the invoice', async () => {
    const dealer = await dealerWithCredit();
    const { orderId, invoice } = await completedOrder(dealer.id);
    await ctx
      .post('/payments', {
        invoiceId: invoice.id,
        amount: 100,
        mode: 'CASH',
        paymentDate: today(),
      })
      .expect(201);

    await ctx.patch(`/orders/${orderId}/revert-completion`, {}).expect(400);

    const dealerAfter = await ctx.prisma.dealer.findUniqueOrThrow({
      where: { id: dealer.id },
    });
    expect(dealerAfter.outstandingBalance.toNumber()).toBe(
      invoice.grandTotal.toNumber() - 100,
    );
  });

  it('refuses to revert once a sales return has been recorded against the order', async () => {
    const dealer = await dealerWithCredit();
    const { orderId } = await completedOrder(dealer.id);
    const orderRecord = await ctx.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });

    await ctx
      .post('/sales-returns', {
        orderId,
        reason: 'faulty',
        returnDate: today(),
        items: [{ productId: orderRecord.items[0].productId, quantity: 1 }],
      })
      .expect(201);

    await ctx.patch(`/orders/${orderId}/revert-completion`, {}).expect(400);
  });
});
