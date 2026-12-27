import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InventoryLogType,
  OrderStatus,
  Prisma,
  ProductUnitCondition,
  ProductUnitEventType,
  ProductUnitStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { InventoryService } from '../inventory/inventory.service';
import { ProductUnitsService } from '../product-units/product-units.service';
import { SerialLifecycleService } from '../product-units/serial-lifecycle.service';
import { recomputeInvoicePaymentStatus } from '../common/utils/invoice-financials';
import { normalizeSerial } from '../common/utils/serial';
import { WarrantyExchangeDto } from './dto/warranty-exchange.dto';

const EXCHANGEABLE: OrderStatus[] = [
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
];
const money = (v: Prisma.Decimal) => v.toDecimalPlaces(2);

/**
 * Warranty replacement with a different product, for when the same product
 * isn't in stock. The defective unit comes back (stock of its product +1,
 * kept as defective) and a unit of the other product goes out (its stock -1),
 * keeping the old warranty end date. On the original order and invoice the
 * old product's line loses that unit and the new product gains one at the
 * price the admin chose, so the invoice changes by that price minus what the
 * old unit cost the customer: more owed, nothing, or less (an overpaid
 * invoice then shows the excess as wallet credit, as returns do).
 */
@Injectable()
export class WarrantyExchangeService {
  constructor(
    private prisma: PrismaService,
    private inventory: InventoryService,
    private units: ProductUnitsService,
    private lifecycle: SerialLifecycleService,
    private activityLog: ActivityLogService,
  ) {}

  async exchange(orderId: string, dto: WarrantyExchangeDto, adminId: string) {
    const serial = normalizeSerial(dto.replacementSerial);
    const { idempotencyKey, ...body } = dto;
    return this.units.idempotent(
      idempotencyKey,
      adminId,
      `EXCHANGE:${orderId}`,
      body,
      async (tx) => {
        await this.lifecycle.lockOrder(tx, orderId);
        const order = await tx.order.findUnique({
          where: { id: orderId },
          include: {
            items: true,
            invoice: { select: { id: true, invoiceNumber: true } },
            dealer: { select: { id: true, businessName: true } },
          },
        });
        if (!order) throw new NotFoundException('Order not found');
        if (!EXCHANGEABLE.includes(order.status) || !order.invoice) {
          throw new BadRequestException(
            'Only a delivered or completed order can have a warranty exchange',
          );
        }

        await this.lifecycle.lockUnits(tx, [dto.unitId]);
        const old = await tx.productUnit.findUnique({
          where: { id: dto.unitId },
          include: { product: { select: { id: true, name: true } } },
        });
        if (
          !old ||
          old.orderId !== order.id ||
          (old.status !== ProductUnitStatus.SOLD &&
            old.status !== ProductUnitStatus.ALLOCATED)
        ) {
          throw new BadRequestException(
            'That unit is not with the customer on this order',
          );
        }
        if (dto.replacementProductId === old.productId) {
          throw new BadRequestException(
            'Same product: use the normal warranty replacement',
          );
        }
        const oldLine = order.items.find((i) => i.productId === old.productId);
        if (!oldLine) {
          throw new BadRequestException(
            `"${old.product.name}" is not on order ${order.orderNumber}`,
          );
        }

        const product = await tx.product.findUnique({
          where: { id: dto.replacementProductId },
          select: {
            id: true,
            name: true,
            wholesalePrice: true,
            trackSerials: true,
            status: true,
          },
        });
        if (!product) throw new NotFoundException('Product not found');
        if (!product.trackSerials) {
          throw new BadRequestException(
            `"${product.name}" doesn't keep serials, so it can't carry the warranty`,
          );
        }
        const fresh = await tx.productUnit.findUnique({
          where: {
            productId_serialKey: {
              productId: product.id,
              serialKey: serial.serialKey,
            },
          },
        });
        if (
          !fresh ||
          fresh.status !== ProductUnitStatus.IN_STOCK ||
          fresh.orderId ||
          fresh.condition !== ProductUnitCondition.GOOD ||
          fresh.replacesUnitId
        ) {
          throw new BadRequestException(
            `Serial ${serial.serialNumber} is not a good, in-stock ${product.name}`,
          );
        }
        await this.lifecycle.lockUnits(tx, [fresh.id]);

        // Prices. The new unit is listed at its line price (or the product
        // price), with the gap to what the customer pays as its discount.
        const newLine = order.items.find((i) => i.productId === product.id);
        const listPrice = money(newLine?.unitPrice ?? product.wholesalePrice);
        const price = money(new Prisma.Decimal(dto.price));
        if (price.greaterThan(listPrice)) {
          throw new BadRequestException(
            `The price can't be above ${listPrice.toFixed(2)}, the price of "${product.name}"`,
          );
        }
        const lastOld = oldLine.quantity === 1;
        const removedDiscount = lastOld
          ? oldLine.allocatedDiscount
          : money(oldLine.allocatedDiscount.div(oldLine.quantity));
        const removedNet = lastOld
          ? oldLine.netLineTotal
          : money(oldLine.netUnitPrice);

        const shelf = await this.lifecycle.beginShelfGuard(tx, [
          old.productId,
          product.id,
        ]);

        // Order lines.
        if (lastOld) {
          await tx.orderItem.delete({ where: { id: oldLine.id } });
        } else {
          const quantity = oldLine.quantity - 1;
          const netLineTotal = oldLine.netLineTotal.sub(removedNet);
          await tx.orderItem.update({
            where: { id: oldLine.id },
            data: {
              quantity,
              lineTotal: oldLine.unitPrice.mul(quantity),
              allocatedDiscount: oldLine.allocatedDiscount.sub(removedDiscount),
              netLineTotal,
            },
          });
        }
        const addedDiscount = listPrice.sub(price);
        if (newLine) {
          const quantity = newLine.quantity + 1;
          const netLineTotal = newLine.netLineTotal.add(price);
          await tx.orderItem.update({
            where: { id: newLine.id },
            data: {
              quantity,
              lineTotal: newLine.unitPrice.mul(quantity),
              allocatedDiscount: newLine.allocatedDiscount.add(addedDiscount),
              netLineTotal,
              netUnitPrice: money(netLineTotal.div(quantity)),
            },
          });
        } else {
          await tx.orderItem.create({
            data: {
              orderId: order.id,
              productId: product.id,
              quantity: 1,
              unitPrice: listPrice,
              lineTotal: listPrice,
              allocatedDiscount: addedDiscount,
              netLineTotal: price,
              netUnitPrice: price,
            },
          });
        }

        // Totals, by the same deltas on order and invoice.
        const subtotalDelta = listPrice.sub(oldLine.unitPrice);
        const discountDelta = addedDiscount.sub(removedDiscount);
        const totalDelta = subtotalDelta.sub(discountDelta);
        await tx.order.update({
          where: { id: order.id },
          data: {
            subtotal: { increment: subtotalDelta },
            discount: { increment: discountDelta },
            totalAmount: { increment: totalDelta },
          },
        });
        await tx.invoice.update({
          where: { id: order.invoice.id },
          data: {
            subtotal: { increment: subtotalDelta },
            discountTotal: { increment: discountDelta },
            grandTotal: { increment: totalDelta },
          },
        });
        // A completed order already counts in what the customer owes.
        if (order.status === OrderStatus.COMPLETED && !totalDelta.isZero()) {
          await tx.dealer.update({
            where: { id: order.dealerId },
            data: { outstandingBalance: { increment: totalDelta } },
          });
        }
        await recomputeInvoicePaymentStatus(tx, order.invoice.id);

        // Stock: the defective unit is back on the shelf, the new one left.
        const ref = `${order.orderNumber} / ${order.invoice.invoiceNumber}`;
        await this.inventory.recordMovement(tx, {
          productId: old.productId,
          type: InventoryLogType.RELEASE,
          quantityIn: 1,
          reference: `Warranty exchange on ${ref}: defective ${old.serialNumber} back`,
        });
        await this.inventory.recordMovement(tx, {
          productId: product.id,
          type: InventoryLogType.RESERVE,
          quantityOut: 1,
          reference: order.id,
        });

        // Serials.
        const outRes = await tx.productUnit.updateMany({
          where: { id: old.id, orderId: order.id, status: old.status },
          data: {
            status: ProductUnitStatus.IN_STOCK,
            condition: ProductUnitCondition.DEFECTIVE,
            orderId: null,
          },
        });
        const inRes = await tx.productUnit.updateMany({
          where: {
            id: fresh.id,
            status: ProductUnitStatus.IN_STOCK,
            orderId: null,
          },
          data: {
            status: old.status,
            orderId: order.id,
            replacesUnitId: old.id,
            allocatedAt: new Date(),
            soldAt: old.soldAt,
            warrantyStartsAt: old.warrantyStartsAt,
            warrantyExpiresAt: old.warrantyExpiresAt,
            warrantyManual: true,
          },
        });
        if (outRes.count !== 1 || inRes.count !== 1) {
          throw new ConflictException(
            'A unit changed meanwhile, reload and try again',
          );
        }
        const priceNote = `${product.name} at ${price.toFixed(2)} (list ${listPrice.toFixed(2)}), invoice ${totalDelta.isNegative() ? '' : '+'}${totalDelta.toFixed(2)}`;
        await this.lifecycle.addEvent(
          tx,
          {
            id: old.id,
            status: ProductUnitStatus.IN_STOCK,
            condition: ProductUnitCondition.DEFECTIVE,
          },
          {
            type: ProductUnitEventType.WARRANTY_SWAP_OUT,
            adminId,
            documentId: order.id,
            documentRef: ref,
            partyName: order.dealer.businessName,
            reason: dto.reason,
            faultNote: dto.faultNote?.trim() || null,
            // The invoice change, for the return note.
            amount: totalDelta,
            details: `Replaced by ${fresh.serialNumber}, ${priceNote}`,
          },
        );
        await this.lifecycle.addEvent(
          tx,
          {
            id: fresh.id,
            status: old.status,
            condition: ProductUnitCondition.GOOD,
          },
          {
            type: ProductUnitEventType.WARRANTY_SWAP_IN,
            adminId,
            documentId: order.id,
            documentRef: ref,
            partyName: order.dealer.businessName,
            reason: dto.reason,
            amount: price,
            details: `Replaces ${old.serialNumber} (${old.product.name})`,
          },
        );
        await shelf.assert();

        await this.activityLog.log(tx, {
          adminId,
          action: 'WARRANTY_EXCHANGE',
          targetId: order.id,
          details: `${old.product.name} ${old.serialNumber} exchanged for ${product.name} ${fresh.serialNumber} on ${ref}: charged ${price.toFixed(2)} of ${listPrice.toFixed(2)}, old unit ${removedNet.toFixed(2)}, invoice ${totalDelta.isNegative() ? '' : '+'}${totalDelta.toFixed(2)} (${dto.reason})`,
        });
        return {
          oldUnitId: old.id,
          newUnitId: fresh.id,
          invoiceChange: totalDelta.toFixed(2),
        };
      },
    );
  }
}
