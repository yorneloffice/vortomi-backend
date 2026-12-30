import { and, desc, eq } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import type { Database } from '../../db/client.ts'
import { messageMedia, messages, orders } from '../../db/schema/index.ts'
import { withMember } from '../access/member-scope.ts'
import type { ChannelCredentials } from '../channels/channel-credentials.ts'
import { type MediaStores, storeFor } from '../chat-media/media-archiver.ts'
import { ConversationNotFoundError } from '../conversations/conversation-commands.ts'
import type { ConversationQueries } from '../conversations/conversation-queries.ts'
import type { MediaDownloader } from '../whatsapp/cloud-api.client.ts'
import { type PaymentFile, openPaymentOrder, receivePayment } from './payment-intake.ts'
import type { PurchaseReader } from './purchase-reader.ts'

/** Only a photo or document the customer sent can be registered as their payment. */
export class NotAPaymentFileError extends Error {
  constructor() {
    super('That message carries no photo or document of the customer')
    this.name = 'NotAPaymentFileError'
  }
}

/** Where a message's file can be read from: Meta (7 days) or our copy. */
interface FileSource {
  waMediaId: string
  channelAccountId: string
  kind: 'image' | 'document'
  objectKey: string | null
}

/**
 * «Registrar como pago»: someone of the team says a photo of the chat is a payment. It goes to the
 * order waiting for one, or opens an order to review. The customer is told nothing: a person is
 * already there.
 */
export class PaymentRegistration {
  constructor(
    private readonly db: Database,
    private readonly conversations: Pick<ConversationQueries, 'get'>,
    private readonly credentials: ChannelCredentials,
    private readonly downloader: MediaDownloader | null,
    private readonly stores: MediaStores,
    private readonly purchases: Pick<PurchaseReader, 'start'> | null,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  async register(tenantId: string, userId: string, conversationId: string, messageId: number): Promise<{ orderId: string }> {
    const { source, message } = await withMember(this.db, tenantId, userId, async (scope) => {
      const conversation = await this.conversations.get(scope, conversationId)
      if (!conversation) throw new ConversationNotFoundError()
      const [row] = await scope.tx
        .select({ type: messages.type, body: messages.body, direction: messages.direction, waMessageId: messages.waMessageId, waMediaId: messages.waMediaId, status: messageMedia.status, objectKey: messageMedia.objectKey })
        .from(messages)
        .leftJoin(messageMedia, and(eq(messageMedia.tenantId, messages.tenantId), eq(messageMedia.messageId, messages.id)))
        .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId), eq(messages.id, messageId)))
      if (!row || row.direction !== 'in' || !row.waMessageId || !row.waMediaId || (row.type !== 'image' && row.type !== 'document')) throw new NotAPaymentFileError()
      const source: FileSource = { waMediaId: row.waMediaId, channelAccountId: conversation.channelAccountId, kind: row.type, objectKey: row.status === 'stored' ? row.objectKey : null }
      return { source, message: { conversationId, waMessageId: row.waMessageId, waMediaId: row.waMediaId, caption: row.body } }
    })
    const file = await this.fetch(tenantId, source)
    // Membership is checked again: the file may have taken a while to arrive.
    const { orderId, opened } = await withMember(this.db, tenantId, userId, async (scope) => {
      const [waiting] = await scope.tx
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.tenantId, tenantId), eq(orders.conversationId, conversationId), eq(orders.status, 'awaiting_payment')))
        .orderBy(desc(orders.createdAt))
        .limit(1)
      if (waiting && file) {
        await receivePayment(scope, waiting.id, source.waMediaId, file)
        return { orderId: waiting.id, opened: false }
      }
      return { orderId: await openPaymentOrder(scope, message, file), opened: true }
    })
    if (opened) this.purchases?.start(tenantId, { orderId, conversationId, waMessageId: message.waMessageId })
    return { orderId }
  }

  /** The original from Meta while it keeps it, else our copy; null when neither has it. */
  private async fetch(tenantId: string, source: FileSource): Promise<PaymentFile | null> {
    try {
      const token = await this.credentials.accessTokenFor(tenantId, source.channelAccountId)
      if (token && this.downloader) return await this.downloader.downloadMedia(source.waMediaId, token)
    } catch (error) {
      this.log.warn({ err: error, tenantId }, 'Payment photo not given by Meta; using our copy')
    }
    try {
      const store = this.stores[storeFor(source.kind)]
      return store && source.objectKey ? await store.get(source.objectKey, source.kind, 'full') : null
    } catch (error) {
      this.log.warn({ err: error, tenantId }, 'Payment photo could not be read; registered without it')
      return null
    }
  }
}
