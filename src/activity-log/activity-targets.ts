import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Turns the ids an activity entry points at (its targetId, and any ids
 * written inside its details) into something a person can read: what kind of
 * record it is, its number or name, and the admin page that shows it.
 *
 * An entry's targetId can belong to any table, and ids are UUIDs that never
 * repeat across tables, so every candidate table is asked once for the whole
 * page of ids. Read only. An id no table has any more (the record was
 * deleted) is simply left out; the caller shows it as gone.
 */

export type ActivityTargetKind =
  | 'ORDER'
  | 'INVOICE'
  | 'CUSTOMER'
  | 'PRODUCT'
  | 'PURCHASE'
  | 'PAYMENT'
  | 'SUPPLIER'
  | 'SUPPLIER_PAYMENT'
  | 'EXPENSE'
  | 'INVESTMENT'
  | 'INVESTOR'
  | 'SALES_RETURN'
  | 'PURCHASE_RETURN'
  | 'REPLACEMENT'
  | 'SERIAL'
  | 'CATEGORY'
  | 'BRAND'
  | 'REPRESENTATIVE'
  | 'CHEQUE'
  | 'CHEQUE_IMPORT'
  | 'REFUND'
  | 'CASH_ADJUSTMENT'
  | 'COMMISSION_SETTLEMENT'
  | 'COMMISSION_RULE'
  | 'BANNER'
  | 'ADMIN';

export interface ActivityTarget {
  kind: ActivityTargetKind;
  /** Its number or name, e.g. ORD-2026-00105. */
  label: string;
  /** Who or what it belongs to, e.g. the customer. */
  sublabel: string | null;
  /** Money on the record, as stored. */
  amount: string | null;
  /** Admin page that shows it. */
  href: string | null;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** At most this many ids are looked up for one page. */
const MAX_IDS = 120;

/** Ids written inside a details text (JSON or plain). */
export function idsInText(text: string | null | undefined): string[] {
  return text
    ? [...new Set(text.match(UUID)?.map((id) => id.toLowerCase()) ?? [])]
    : [];
}

const q = (value: string) => encodeURIComponent(value);
const money = (value: { toString(): string } | null | undefined) =>
  value == null ? null : value.toString();

export async function resolveActivityTargets(
  prisma: PrismaService,
  rawIds: (string | null | undefined)[],
): Promise<Map<string, ActivityTarget>> {
  const ids = [
    ...new Set(
      rawIds.filter((id): id is string => !!id).map((id) => id.toLowerCase()),
    ),
  ]
    .filter((id) => /^[0-9a-f-]{36}$/.test(id))
    .slice(0, MAX_IDS);
  const found = new Map<string, ActivityTarget>();
  if (ids.length === 0) return found;
  const put = (id: string, target: ActivityTarget) =>
    found.set(id.toLowerCase(), target);

  type Where = { id: { in: string[] } };
  // One loader per table, keyed by its table name.
  const loaders: Record<string, (where: Where) => Promise<void>> = {
    Order: (where) =>
      prisma.order
        .findMany({
          where,
          select: {
            id: true,
            orderNumber: true,
            dealer: { select: { businessName: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'ORDER',
              label: r.orderNumber,
              sublabel: r.dealer?.businessName ?? null,
              amount: null,
              href: `/admin/orders/${r.id}`,
            }),
          ),
        ),
    Invoice: (where) =>
      prisma.invoice
        .findMany({
          where,
          select: {
            id: true,
            invoiceNumber: true,
            grandTotal: true,
            dealer: { select: { businessName: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'INVOICE',
              label: r.invoiceNumber,
              sublabel: r.dealer?.businessName ?? null,
              amount: money(r.grandTotal),
              href: `/admin/invoices/${r.id}`,
            }),
          ),
        ),
    Dealer: (where) =>
      prisma.dealer
        .findMany({
          where,
          select: { id: true, businessName: true, ownerName: true },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'CUSTOMER',
              label: r.businessName,
              sublabel: r.ownerName,
              amount: null,
              href: `/admin/dealers/${r.id}`,
            }),
          ),
        ),
    Product: (where) =>
      prisma.product
        .findMany({
          where,
          select: { id: true, name: true, productCode: true },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'PRODUCT',
              label: r.name,
              sublabel: r.productCode,
              amount: null,
              href: `/admin/products?q=${q(r.productCode)}`,
            }),
          ),
        ),
    Purchase: (where) =>
      prisma.purchase
        .findMany({
          where,
          select: {
            id: true,
            invoiceNumber: true,
            totalValue: true,
            supplier: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'PURCHASE',
              label: r.invoiceNumber,
              sublabel: r.supplier?.name ?? null,
              amount: money(r.totalValue),
              href: `/admin/purchases/${r.id}`,
            }),
          ),
        ),
    Payment: (where) =>
      prisma.payment
        .findMany({
          where,
          select: {
            id: true,
            amount: true,
            mode: true,
            chequeNumber: true,
            invoice: { select: { id: true, invoiceNumber: true } },
            dealer: { select: { businessName: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'PAYMENT',
              label: r.invoice?.invoiceNumber
                ? `${r.mode === 'CHEQUE' && r.chequeNumber ? `Cheque ${r.chequeNumber}` : 'Payment'} for ${r.invoice.invoiceNumber}`
                : r.mode === 'CHEQUE' && r.chequeNumber
                  ? `Cheque ${r.chequeNumber}`
                  : 'Payment',
              sublabel: r.dealer?.businessName ?? null,
              amount: money(r.amount),
              href: r.invoice
                ? `/admin/invoices/${r.invoice.id}`
                : '/admin/payments',
            }),
          ),
        ),
    Supplier: (where) =>
      prisma.supplier
        .findMany({ where, select: { id: true, name: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'SUPPLIER',
              label: r.name,
              sublabel: null,
              amount: null,
              href: `/admin/credits/${r.id}`,
            }),
          ),
        ),
    SupplierPayment: (where) =>
      prisma.supplierPayment
        .findMany({
          where,
          select: {
            id: true,
            amount: true,
            mode: true,
            supplierId: true,
            supplier: { select: { name: true } },
            category: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'SUPPLIER_PAYMENT',
              label:
                r.category?.name ??
                `${r.mode === 'CHEQUE' ? 'Cheque' : r.mode === 'CASH' ? 'Cash' : 'Bank'} settlement`,
              sublabel: r.supplier?.name ?? null,
              amount: money(r.amount),
              href: `/admin/credits/${r.supplierId}`,
            }),
          ),
        ),
    Expense: (where) =>
      prisma.expense
        .findMany({
          where,
          select: { id: true, description: true, amount: true },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'EXPENSE',
              label: r.description,
              sublabel: null,
              amount: money(r.amount),
              href: `/admin/expenses?q=${q(r.description)}`,
            }),
          ),
        ),
    Investment: (where) =>
      prisma.investment
        .findMany({
          where,
          select: {
            id: true,
            amount: true,
            investorId: true,
            investor: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'INVESTMENT',
              label: Number(r.amount) < 0 ? 'Withdrawal' : 'Investment',
              sublabel: r.investor?.name ?? null,
              amount: money(r.amount),
              href: `/admin/investments?investor=${r.investorId}`,
            }),
          ),
        ),
    Investor: (where) =>
      prisma.investor
        .findMany({ where, select: { id: true, name: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'INVESTOR',
              label: r.name,
              sublabel: null,
              amount: null,
              href: `/admin/investors/${r.id}/statement`,
            }),
          ),
        ),
    SalesReturn: (where) =>
      prisma.salesReturn
        .findMany({
          where,
          select: {
            id: true,
            returnNumber: true,
            totalAmount: true,
            orderId: true,
            dealer: { select: { businessName: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'SALES_RETURN',
              label: r.returnNumber,
              sublabel: r.dealer?.businessName ?? null,
              amount: money(r.totalAmount),
              href: `/admin/orders/${r.orderId}`,
            }),
          ),
        ),
    PurchaseReturn: (where) =>
      prisma.purchaseReturn
        .findMany({
          where,
          select: {
            id: true,
            returnNumber: true,
            totalAmount: true,
            purchaseId: true,
            supplierId: true,
            supplier: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'PURCHASE_RETURN',
              label: r.returnNumber,
              sublabel: r.supplier?.name ?? null,
              amount: money(r.totalAmount),
              href: r.purchaseId
                ? `/admin/purchases/${r.purchaseId}`
                : `/admin/credits/${r.supplierId}`,
            }),
          ),
        ),
    PurchaseReturnReplacement: (where) =>
      prisma.purchaseReturnReplacement
        .findMany({
          where,
          select: {
            id: true,
            replacementNumber: true,
            supplierId: true,
            supplier: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'REPLACEMENT',
              label: r.replacementNumber,
              sublabel: r.supplier?.name ?? null,
              amount: null,
              href: `/admin/credits/${r.supplierId}`,
            }),
          ),
        ),
    ProductUnit: (where) =>
      prisma.productUnit
        .findMany({
          where,
          select: {
            id: true,
            serialNumber: true,
            product: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'SERIAL',
              label: r.serialNumber,
              sublabel: r.product?.name ?? null,
              amount: null,
              href: `/admin/units/${r.id}`,
            }),
          ),
        ),
    Category: (where) =>
      prisma.category
        .findMany({ where, select: { id: true, name: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'CATEGORY',
              label: r.name,
              sublabel: null,
              amount: null,
              href: `/admin/products?category=${r.id}`,
            }),
          ),
        ),
    Brand: (where) =>
      prisma.brand
        .findMany({ where, select: { id: true, name: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'BRAND',
              label: r.name,
              sublabel: null,
              amount: null,
              href: '/admin/brands',
            }),
          ),
        ),
    Representative: (where) =>
      prisma.representative
        .findMany({ where, select: { id: true, name: true, username: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'REPRESENTATIVE',
              label: r.name,
              sublabel: r.username,
              amount: null,
              href: `/admin/representatives/${r.id}`,
            }),
          ),
        ),
    ChequeFlowEntry: (where) =>
      prisma.chequeFlowEntry
        .findMany({
          where,
          select: {
            id: true,
            chequeNumber: true,
            partyName: true,
            bankName: true,
            amount: true,
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'CHEQUE',
              label: r.chequeNumber ? `Cheque ${r.chequeNumber}` : 'Cheque',
              sublabel:
                [r.partyName, r.bankName].filter(Boolean).join(', ') || null,
              amount: money(r.amount),
              href: r.chequeNumber
                ? `/admin/cheque-flow?q=${q(r.chequeNumber)}`
                : '/admin/cheque-flow',
            }),
          ),
        ),
    ChequeFlowImport: (where) =>
      prisma.chequeFlowImport
        .findMany({ where, select: { id: true, fileName: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'CHEQUE_IMPORT',
              label: r.fileName,
              sublabel: null,
              amount: null,
              href: '/admin/cheque-flow',
            }),
          ),
        ),
    Refund: (where) =>
      prisma.refund
        .findMany({
          where,
          select: { id: true, refundNumber: true, amount: true },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'REFUND',
              label: r.refundNumber,
              sublabel: null,
              amount: money(r.amount),
              href: `/admin/refunds?q=${q(r.refundNumber)}`,
            }),
          ),
        ),
    CashAdjustment: (where) =>
      prisma.cashAdjustment
        .findMany({
          where,
          select: { id: true, adjustmentNumber: true, amount: true },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'CASH_ADJUSTMENT',
              label: r.adjustmentNumber,
              sublabel: null,
              amount: money(r.amount),
              href: '/admin/liquid-cash',
            }),
          ),
        ),
    RepresentativeSettlement: (where) =>
      prisma.representativeSettlement
        .findMany({
          where,
          select: {
            id: true,
            settlementNumber: true,
            representative: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'COMMISSION_SETTLEMENT',
              label: r.settlementNumber,
              sublabel: r.representative?.name ?? null,
              amount: null,
              href: `/admin/commission/settlements/${r.id}`,
            }),
          ),
        ),
    CommissionRule: (where) =>
      prisma.commissionRule
        .findMany({
          where,
          select: {
            id: true,
            campaignName: true,
            product: { select: { name: true } },
          },
        })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'COMMISSION_RULE',
              label: r.campaignName ?? r.product?.name ?? 'Commission rule',
              sublabel: r.campaignName ? (r.product?.name ?? null) : null,
              amount: null,
              href: '/admin/commission',
            }),
          ),
        ),
    Banner: (where) =>
      prisma.banner
        .findMany({ where, select: { id: true, title: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'BANNER',
              label: r.title ?? 'Banner',
              sublabel: null,
              amount: null,
              href: '/admin/banners',
            }),
          ),
        ),
    Admin: (where) =>
      prisma.admin
        .findMany({ where, select: { id: true, name: true } })
        .then((rows) =>
          rows.forEach((r) =>
            put(r.id, {
              kind: 'ADMIN',
              label: r.name,
              sublabel: null,
              amount: null,
              href: null,
            }),
          ),
        ),
  };

  // Which table holds each id: one round trip, then only those tables are read.
  const tables = Object.keys(loaders);
  const owners = await prisma.$queryRaw<{ id: string; t: string }[]>(
    Prisma.sql`${Prisma.join(
      tables.map(
        (table) =>
          Prisma.sql`SELECT id, ${table}::text AS t FROM ${Prisma.raw(`"${table}"`)} WHERE id = ANY(${ids}::text[])`,
      ),
      ' UNION ALL ',
    )}`,
  );
  const byTable = new Map<string, string[]>();
  for (const { id, t } of owners)
    byTable.set(t, [...(byTable.get(t) ?? []), id]);
  await Promise.all(
    [...byTable].map(([table, tableIds]) =>
      loaders[table]({ id: { in: tableIds } }),
    ),
  );
  return found;
}
