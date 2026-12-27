import { idsInText, resolveActivityTargets } from './activity-targets';
import { PrismaService } from '../prisma/prisma.service';

const ORDER_ID = '07e1a132-83ad-4613-aa32-c7235a7171a0';
const PRODUCT_ID = 'a8bf01ac-6f1c-4067-bc8f-3548267f085d';
const GONE_ID = '11111111-2222-3333-4444-555555555555';

/** Every model a loader may read, each returning nothing unless set below. */
function prismaWith(
  overrides: Record<string, unknown[]>,
  owners: { id: string; t: string }[],
) {
  const models = [
    'order',
    'invoice',
    'dealer',
    'product',
    'purchase',
    'payment',
    'supplier',
    'supplierPayment',
    'expense',
    'investment',
    'investor',
    'salesReturn',
    'purchaseReturn',
    'purchaseReturnReplacement',
    'productUnit',
    'category',
    'brand',
    'representative',
    'chequeFlowEntry',
    'chequeFlowImport',
    'refund',
    'cashAdjustment',
    'representativeSettlement',
    'commissionRule',
    'banner',
    'admin',
  ];
  const queryRaw = jest.fn().mockResolvedValue(owners);
  const findMany: Record<string, jest.Mock> = {};
  const prisma: Record<string, unknown> = { $queryRaw: queryRaw };
  for (const m of models) {
    findMany[m] = jest.fn().mockResolvedValue(overrides[m] ?? []);
    prisma[m] = { findMany: findMany[m] };
  }
  return { prisma: prisma as unknown as PrismaService, queryRaw, findMany };
}

describe('activity targets', () => {
  it('finds ids written in details, once each', () => {
    expect(
      idsInText(
        `Assigned PRODUCT "${PRODUCT_ID}" and ${PRODUCT_ID.toUpperCase()}`,
      ),
    ).toEqual([PRODUCT_ID]);
    expect(idsInText(null)).toEqual([]);
  });

  it('names each id from its own table and reads only the tables that hold one', async () => {
    const { prisma, queryRaw, findMany } = prismaWith(
      {
        order: [
          {
            id: ORDER_ID,
            orderNumber: 'ORD-2026-00075',
            dealer: { businessName: 'AVK MULTI SHOP' },
          },
        ],
        product: [{ id: PRODUCT_ID, name: 'Kettle', productCode: 'DK 18' }],
      },
      [
        { id: ORDER_ID, t: 'Order' },
        { id: PRODUCT_ID, t: 'Product' },
      ],
    );
    const found = await resolveActivityTargets(prisma, [
      ORDER_ID,
      PRODUCT_ID,
      GONE_ID,
      null,
      'not-an-id',
    ]);

    expect(found.get(ORDER_ID)).toEqual({
      kind: 'ORDER',
      label: 'ORD-2026-00075',
      sublabel: 'AVK MULTI SHOP',
      amount: null,
      href: `/admin/orders/${ORDER_ID}`,
    });
    expect(found.get(PRODUCT_ID)?.href).toBe('/admin/products?q=DK%2018');
    // A deleted record is simply not found.
    expect(found.has(GONE_ID)).toBe(false);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(findMany.order).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [ORDER_ID] } } }),
    );
    expect(findMany.invoice).not.toHaveBeenCalled();
  });

  it('asks nothing when there are no ids', async () => {
    const { prisma, queryRaw } = prismaWith({}, []);
    expect((await resolveActivityTargets(prisma, [null, undefined])).size).toBe(
      0,
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
