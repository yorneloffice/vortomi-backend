import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import type { Database } from '../../db/client.ts'
import { agentSettings, messages, orderReceipts, orders } from '../../db/schema/index.ts'
import type { ChannelCredentials } from '../channels/channel-credentials.ts'
import type { InboundTrigger } from '../messaging/away-reply.ts'
import { type BotDelivery, type BotDraft, type BotTarget, botMessageId, findTarget, storeBotText } from '../messaging/bot-delivery.ts'
import { type TenantScope, withTenant } from '../tenancy/tenant-scope.ts'
import type { MediaDownloader } from '../whatsapp/cloud-api.client.ts'
import { saysAnotherPayment, saysPaid } from './payment-caption.ts'
import { type PaymentFile, openPaymentOrder, receivePayment } from './payment-intake.ts'
import type { PurchaseReader } from './purchase-reader.ts'

/** What a payment receipt can come as. */
const RECEIPT_TYPES = new Set(['image', 'document'])

/** Says the receipt arrived, in the business's own voice (the order code stays internal). */
const ACKNOWLEDGEMENT = '¡Recibimos tu comprobante! Lo revisaremos y te confirmaremos en breve.'
/** The same for one more while the team still has another to review. */
const ANOTHER_ACKNOWLEDGEMENT = '¡Recibido también! Ya el equipo está revisando tus pagos.'

/** A second capture this soon after the first belongs to the same payment, unless it says otherwise. */
const SAME_PAYMENT_MS = 10 * 60_000

/** What to do with a file of the customer: keep it with an order, or open one for it. */
type Plan = { target: BotTarget; caption: string | null; reviewing: boolean } & ({ attachTo: string } | { attachTo: null })

/**
 * Payments the customer sends: an image or document while an order of theirs waits for it is kept
 * with that order (status: payment to review); one whose text says it is a payment, with no order
 * waiting for it, opens an order to review. Either way the customer is answered. Nobody confirms a
 * payment here: a person does, from «Pedidos».
 */
export class ReceiptCollector {
  constructor(
    private readonly db: Database,
    private readonly credentials: ChannelCredentials,
    private readonly downloader: MediaDownloader,
    private readonly delivery: BotDelivery,
    private readonly log: Pick<FastifyBaseLogger, 'error'>,
    /** Finds in the chat what a payment without an order is for; without it, a person says it. */
    private readonly purchases: Pick<PurchaseReader, 'start'> | null = null,
  ) {}

  /** Whether this message was a payment (then nothing else answers it). */
  async takes(tenantId: string, trigger: InboundTrigger): Promise<boolean> {
    const { waMediaId, waMessageId, conversationId } = trigger
    if (!waMediaId || !trigger.type || !RECEIPT_TYPES.has(trigger.type)) return false
    const plan = await withTenant(this.db, tenantId, (scope) => this.plan(scope, trigger))
    if (!plan) return false

    let file: PaymentFile | null = null
    try {
      const accessToken = await this.credentials.accessTokenFor(tenantId, plan.target.channelAccountId)
      if (!accessToken) throw new Error('No access token for the number')
      file = await this.downloader.downloadMedia(waMediaId, accessToken)
    } catch (error) {
      this.log.error({ err: error, tenantId, orderId: plan.attachTo }, 'Payment receipt could not be downloaded')
      // The image stays in the chat; a person sees it there and the order stays as it was. A payment
      // that says so is registered anyway: only its copy is missing.
      if (plan.attachTo) return false
    }

    const { orderId, draft } = await withTenant(this.db, tenantId, async (scope): Promise<{ orderId: string; draft: BotDraft | null }> => {
      const orderId = plan.attachTo ?? (await openPaymentOrder(scope, { conversationId, waMessageId, waMediaId, caption: plan.caption }, file))
      if (plan.attachTo && file) await receivePayment(scope, orderId, waMediaId, file)
      const body = plan.reviewing ? ANOTHER_ACKNOWLEDGEMENT : ACKNOWLEDGEMENT
      const messageId = await storeBotText(scope.tx, tenantId, conversationId, botMessageId('receipt', waMessageId), body)
      return { orderId, draft: messageId === null ? null : { messageId, ...plan.target, body } }
    })
    if (draft) await this.delivery.deliver(tenantId, draft)
    if (!plan.attachTo) this.purchases?.start(tenantId, { orderId, conversationId, waMessageId })
    return true
  }

  /** Null when the file is not known to be a payment. */
  private async plan(scope: TenantScope, trigger: InboundTrigger): Promise<Plan | null> {
    const { tx, tenantId } = scope
    const target = await findTarget(tx, tenantId, trigger.conversationId)
    if (!target) return null
    const [message] = await tx
      .select({ body: messages.body })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.waMessageId, trigger.waMessageId)))
    const caption = message?.body?.trim() || null
    const open = await tx
      .select({
        id: orders.id,
        status: orders.status,
        lastReceiptAt: sql<Date | null>`(select max(${orderReceipts.createdAt}) from ${orderReceipts} where ${orderReceipts.tenantId} = ${orders.tenantId} and ${orderReceipts.orderId} = ${orders.id})`.mapWith(orders.createdAt),
      })
      .from(orders)
      .where(and(eq(orders.tenantId, tenantId), eq(orders.conversationId, trigger.conversationId), inArray(orders.status, ['awaiting_payment', 'payment_review'])))
      .orderBy(desc(orders.createdAt))
    const reviewing = open.some((o) => o.status === 'payment_review')
    const plan = { target, caption, reviewing }
    const awaiting = open.find((o) => o.status === 'awaiting_payment')
    if (awaiting) return { ...plan, attachTo: awaiting.id }

    const latest = open[0]
    if (latest && !caption) return { ...plan, attachTo: latest.id }
    // «Así la quiero», with a photo of a cake: not a payment, whatever is being reviewed.
    if (!saysPaid(caption)) return null
    const sameOne = latest && !saysAnotherPayment(caption) && (latest.lastReceiptAt === null || Date.now() - latest.lastReceiptAt.getTime() < SAME_PAYMENT_MS)
    if (sameOne) return { ...plan, attachTo: latest.id }
    // Opening orders by itself is the agent's: where a company keeps it off, a person registers the payment.
    const [agent] = await tx.select({ enabled: agentSettings.enabled }).from(agentSettings).where(eq(agentSettings.tenantId, tenantId))
    if (agent?.enabled) return { ...plan, attachTo: null }
    return latest ? { ...plan, attachTo: latest.id } : null
  }
}
