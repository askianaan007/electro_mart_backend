import { BadRequestException } from '@nestjs/common';
import { SerialLifecycleService } from './serial-lifecycle.service';

const RETURN = { id: 'ret-1', returnNumber: 'PRTN-2026-00008' };

/** A unit sent back on RETURN whose faulty serial was replaced by `source`. */
function setup(source: string) {
  const unit = {
    id: 'u1',
    serialNumber: 'F252T03102691',
    condition: 'DEFECTIVE',
    replacedBy: { serialNumber: 'F252T03101129', source },
  };
  const tx = {
    productUnit: {
      findMany: jest.fn().mockResolvedValue([unit]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    productUnitEvent: {
      findFirst: jest.fn().mockResolvedValue({
        type: 'RETURNED_TO_SUPPLIER',
        documentId: RETURN.id,
      }),
      create: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const service = new SerialLifecycleService({ log: jest.fn() } as never);
  return { service, tx };
}

describe('reverseSupplierReturnUnits', () => {
  it('lets a return be undone when a serial was only swapped for a customer', async () => {
    // Customer warranty swap: the new TV came from our own stock.
    const { service, tx } = setup('OPENING_STOCK');
    await expect(
      service.reverseSupplierReturnUnits(tx as never, RETURN, 'admin'),
    ).resolves.toBe(1);
    expect(tx.productUnit.updateMany).toHaveBeenCalled();
  });

  it('refuses once the supplier has sent a replacement for a serial', async () => {
    const { service, tx } = setup('REPLACEMENT');
    await expect(
      service.reverseSupplierReturnUnits(tx as never, RETURN, 'admin'),
    ).rejects.toThrow(BadRequestException);
    expect(tx.productUnit.updateMany).not.toHaveBeenCalled();
  });
});
