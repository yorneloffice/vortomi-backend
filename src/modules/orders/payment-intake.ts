import { and, desc, eq, sql } from 'drizzle-orm'
import { contacts, conversations, exchangeRates, mediaFiles, orderReceipts, orders } from '../../db/schema/index.ts'
import { PaymentMethodService } from '../payment-methods/payment-method-service.ts'
import type { TenantScope } from '../tenancy/tenant-scope.ts'
import { newOrderCode } from './order-code.ts'
import { methodNamed } from './payment-caption.ts'

/** The customer message that carries a payment. */
export interface PaymentMessage {
  conversationId: string
  waMessageId: string
  waMediaId: string
  /** What the customer wrote with the photo. */
  caption: string | null
}

export interface PaymentFile {
  bytes: Buffer
  mimeType: string
}

/** The payment an order was waiting for arrived: kept with it, and a person reviews it. */
export async function receivePayment(scope: TenantScope, orderId: string, waMediaId: string, file: PaymentFile): Promise<void> {
  await attachReceipt(scope, orderId, waMediaId, file)
  await scope.tx
    .update(orders)
    .set({ status: 'payment_review', updatedAt: sql`now()` })
    .where(and(eq(orders.tenantId, scope.tenantId), eq(orders.id, orderId), eq(orders.status, 'awaiting_payment')))
}

/** Keeps a file the customer sent with an order; the same file again changes nothing. */
async function attachReceipt({ tx, tenantId }: TenantScope, orderId: string, waMediaId: string, file: PaymentFile): Promise<void> {
  await tx.insert(mediaFiles).values({ tenantId, waMediaId, mimeType: file.mimeType, sizeBytes: file.bytes.length, content: file.bytes }).onConflictDoNothing()
  const [kept] = await tx.select({ id: mediaFiles.id }).from(mediaFiles).where(and(eq(mediaFiles.tenantId, tenantId), eq(mediaFiles.waMediaId, waMediaId)))
  await tx.insert(orderReceipts).values({ tenantId, orderId, mediaId: kept!.id }).onConflictDoNothing()
}

/**
 * Opens an order to review from a payment nobody was waiting for, once per message, and leaves the
 * conversation to a person. What was bought is not known yet (no lines): the chat or a person says it.
 * A payment marked «No es un pago» by mistake is opened again. The file may be missing (Meta did not
 * give it): the payment is registered the same, and its photo stays in the chat.
 */
export async function openPaymentOrder(scope: TenantScope, message: PaymentMessage, file: PaymentFile | null): Promise<string> {
  const { tx, tenantId } = scope
  const sourceKey = `payment:${message.waMessageId}`
  await tx
    .insert(orders)
    .values({
      tenantId,
      conversationId: message.conversationId,
      code: newOrderCode(),
      status: 'payment_review',
      sourceKey,
      origin: 'payment',
      customerName: await customerName(scope, message.conversationId),
      fulfillment: null,
      paymentMethodId: methodNamed(message.caption, await new PaymentMethodService().list(scope, { visibleOnly: true }))?.id ?? null,
      subtotalCents: 0,
      deliveryCents: 0,
      bsPerUsd: await currentRate(scope),
    })
    .onConflictDoNothing({ target: [orders.tenantId, orders.sourceKey] })
  const mine = and(eq(orders.tenantId, tenantId), eq(orders.sourceKey, sourceKey))
  const [order] = await tx.select({ id: orders.id, status: orders.status }).from(orders).where(mine).for('update')
  if (order!.status === 'cancelled') await tx.update(orders).set({ status: 'payment_review', updatedAt: sql`now()` }).where(mine)
  if (file) await attachReceipt(scope, order!.id, message.waMediaId, file)
  await tx
    .update(conversations)
    .set({ handoffAt: sql`now()`, handoffReason: 'payment_received' })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, message.conversationId)))
  return order!.id
}

/** The name the company gave them, else the one of their WhatsApp, else their number. */
async function customerName({ tx, tenantId }: TenantScope, conversationId: string): Promise<string> {
  const [contact] = await tx
    .select({ name: contacts.name, displayName: contacts.displayName, waId: contacts.waId })
    .from(conversations)
    .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
  return (contact?.name?.trim() || contact?.displayName?.trim() || contact?.waId || 'Cliente').slice(0, 80)
}

async function currentRate({ tx, tenantId }: TenantScope): Promise<string | null> {
  const [row] = await tx.select({ rate: exchangeRates.rate }).from(exchangeRates).where(eq(exchangeRates.tenantId, tenantId)).orderBy(desc(exchangeRates.createdAt)).limit(1)
  return row ? Number(row.rate).toFixed(2) : null
}
