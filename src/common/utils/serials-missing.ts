import { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Units of serial-tracked products on approved and later orders that are
 * still with the customer but have no serial on the order. Keyed by order id;
 * orders with none missing are left out. Read only.
 */
export async function serialsMissingByOrder(
  prisma: Db,
  filter: { orderIds?: string[]; dealerId?: string },
): Promise<Map<string, number>> {
  if (filter.orderIds && filter.orderIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ orderId: string; missing: number }[]>`
      SELECT o.id AS "orderId",
        SUM(GREATEST(oi.quantity - COALESCE(r.q, 0) - COALESCE(u.c, 0), 0))::int AS missing
      FROM "Order" o
      JOIN "OrderItem" oi ON oi."orderId" = o.id
      JOIN "Product" p ON p.id = oi."productId" AND p."trackSerials" = true
      LEFT JOIN (
        SELECT sr."orderId", sri."productId", SUM(sri.quantity) AS q
        FROM "SalesReturnItem" sri
        JOIN "SalesReturn" sr ON sr.id = sri."salesReturnId"
        GROUP BY sr."orderId", sri."productId"
      ) r ON r."orderId" = o.id AND r."productId" = oi."productId"
      LEFT JOIN (
        SELECT "orderId", "productId", COUNT(*) AS c
        FROM "ProductUnit"
        WHERE "orderId" IS NOT NULL
        GROUP BY "orderId", "productId"
      ) u ON u."orderId" = o.id AND u."productId" = oi."productId"
      WHERE o.status::text IN ('APPROVED', 'PACKED', 'DELIVERED', 'COMPLETED')
        ${filter.orderIds ? Prisma.sql`AND o.id IN (${Prisma.join(filter.orderIds)})` : Prisma.empty}
        ${filter.dealerId ? Prisma.sql`AND o."dealerId" = ${filter.dealerId}` : Prisma.empty}
      GROUP BY o.id
      HAVING SUM(GREATEST(oi.quantity - COALESCE(r.q, 0) - COALESCE(u.c, 0), 0)) > 0`;
  return new Map(rows.map((r) => [r.orderId, r.missing]));
}
