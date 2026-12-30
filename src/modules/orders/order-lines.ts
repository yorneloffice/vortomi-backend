import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { SALE_UNITS } from '../../db/schema/enums.ts'
import { orderLines, orders, paymentMethods, productVariants, products } from '../../db/schema/index.ts'
import { UNIT_RULE, canSell, hasAtMostTwoDecimals } from '../inventory/sale-quantity.ts'
import { PaymentMethodNotFoundError } from '../payment-methods/payment-method-service.ts'
import type { TenantScope } from '../tenancy/tenant-scope.ts'
import { type PricedLine, lineCents } from './order-quote.ts'

/** What a product nobody has in an inventory is kept under: a person or the chat named it. */
export const HAND_WRITTEN = 'hand'

/** What was bought, as a person completes it. A product of the inventory comes with its version's id. */
export const orderLinesInput = z.object({
  lines: z
    .array(
      z.object({
        variantId: z.uuid().nullable().default(null),
        name: z.string().trim().min(1).max(120),
        quantity: z.number().positive().max(1000).refine(hasAtMostTwoDecimals),
        saleUnit: z.enum(SALE_UNITS).default('unit'),
        // What was agreed with the customer, which may not be today's price of the inventory.
        unitPriceCents: z.number().int().min(0).max(10_000_000),
      }),
    )
    .min(1)
    .max(20),
  /** How it was paid: one of the company's methods; null when none says it. */
  paymentMethodId: z.uuid().nullable().default(null),
})
export type OrderLinesInput = z.infer<typeof orderLinesInput>

/** Only an order opened by a payment, before it is confirmed, has its products written afterwards. */
export class OrderNotEditableError extends Error {
  constructor() {
    super('The products of this order cannot be changed')
    this.name = 'OrderNotEditableError'
  }
}

/** The quantity does not fit how that product is sold (half a unit, less than its minimum). */
export class OrderQuantityError extends Error {
  constructor() {
    super('That quantity does not fit how the product is sold')
    this.name = 'OrderQuantityError'
  }
}

/** Nothing says what was bought: it cannot be confirmed yet. */
export class OrderWithoutLinesError extends Error {
  constructor() {
    super('The order does not say what was bought')
    this.name = 'OrderWithoutLinesError'
  }
}

/** The lines as they are kept: an inventory product takes its unit from there, so its stock can move. */
export async function linesFrom({ tx, tenantId }: TenantScope, input: OrderLinesInput): Promise<PricedLine[]> {
  const ids = input.lines.flatMap((l) => (l.variantId ? [l.variantId] : []))
  const variants = ids.length
    ? await tx
        .select({ id: productVariants.id, saleUnit: products.saleUnit, minQuantity: products.minQuantity, quantityStep: products.quantityStep })
        .from(productVariants)
        .innerJoin(products, and(eq(products.tenantId, productVariants.tenantId), eq(products.id, productVariants.productId)))
        .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.id, ids)))
    : []
  return input.lines.map(({ variantId, ...line }) => {
    // Deleted from the inventory meanwhile: it stays as the person wrote it.
    const variant = variants.find((v) => v.id === variantId)
    if (!canSell(line.quantity, variant ?? { ...UNIT_RULE, saleUnit: line.saleUnit, quantityStep: 0.01, minQuantity: 0.01 })) throw new OrderQuantityError()
    return { ...line, productRef: variant?.id ?? HAND_WRITTEN, saleUnit: variant?.saleUnit ?? line.saleUnit }
  })
}

/** Replaces what an order says was bought, and what it adds up to. */
export async function replaceLines({ tx, tenantId }: TenantScope, orderId: string, lines: readonly PricedLine[], also: { bsPerUsd?: string | null; paymentMethodId?: string | null } = {}): Promise<void> {
  await tx.delete(orderLines).where(and(eq(orderLines.tenantId, tenantId), eq(orderLines.orderId, orderId)))
  await tx.insert(orderLines).values(lines.map((line, position) => ({ tenantId, orderId, position, ...line })))
  await tx
    .update(orders)
    .set({ ...also, subtotalCents: lines.reduce((sum, l) => sum + lineCents(l), 0), updatedAt: sql`now()` })
    .where(and(eq(orders.tenantId, tenantId), eq(orders.id, orderId)))
}

export async function hasLines({ tx, tenantId }: TenantScope, orderId: string): Promise<boolean> {
  const [line] = await tx.select({ position: orderLines.position }).from(orderLines).where(and(eq(orderLines.tenantId, tenantId), eq(orderLines.orderId, orderId))).limit(1)
  return line !== undefined
}

/** The method is one of the company's (the key would refuse another's, with a worse error). */
export async function checkMethod({ tx, tenantId }: TenantScope, methodId: string | null): Promise<void> {
  if (!methodId) return
  const [method] = await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(eq(paymentMethods.tenantId, tenantId), eq(paymentMethods.id, methodId)))
  if (!method) throw new PaymentMethodNotFoundError()
}
