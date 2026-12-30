// Payments the customer sends without an order: registered by themselves for a person to review,
// with what was bought when the chat makes it clear, and answered every time. The model never
// decides a price, and nothing is confirmed until someone says what was bought.
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { agentSettings, conversations, messageMedia, messages, orderLines, orderReceipts, orders, paymentMethods, productVariants, products } from '../../src/db/schema/index.ts'
import type { ChatModel, ChatReply, ChatRequest } from '../../src/modules/agent/chat-model.ts'
import type { ChannelCredentials } from '../../src/modules/channels/channel-credentials.ts'
import { IngestService } from '../../src/modules/conversations/ingest.service.ts'
import { BotDelivery } from '../../src/modules/messaging/bot-delivery.ts'
import { PurchaseReader } from '../../src/modules/orders/purchase-reader.ts'
import { ReceiptCollector } from '../../src/modules/orders/receipt-collector.ts'
import { withTenant } from '../../src/modules/tenancy/tenant-scope.ts'
import type { MediaDownloader } from '../../src/modules/whatsapp/cloud-api.client.ts'
import { FakeSender, buildTestApp, silentLog, testCredentials } from '../helpers/app.ts'
import { bearer, seedAssignees, seedMembership, seedUser } from '../helpers/auth.ts'
import { FakeMediaStore } from '../helpers/media-store.ts'
import { platform } from '../helpers/platform.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

/** Notes what the test says the chat makes clear; null: it calls nothing. */
class FakeReader implements ChatModel {
  items: unknown[] | null = null
  failsAfter = false
  results: unknown[] = []
  requests: ChatRequest[] = []
  async reply(request: ChatRequest): Promise<ChatReply> {
    this.requests.push(request)
    if (this.items) {
      try {
        this.results.push(await request.tools[0]!.run({ items: this.items }))
      } catch (error) {
        this.results.push({ error: (error as Error).message })
      }
    }
    if (this.failsAfter) throw new Error('empty answer')
    return { text: 'OK', usage: { inputTokens: 1, outputTokens: 1 } }
  }
}

class FakeDownloader implements MediaDownloader {
  fails = false
  downloadMedia(mediaId: string) {
    return this.fails ? Promise.reject(new Error('gone')) : Promise.resolve({ bytes: Buffer.from(`photo ${mediaId}`), mimeType: 'image/jpeg' })
  }
}

const FIRST = '¡Recibimos tu comprobante! Lo revisaremos y te confirmaremos en breve.'
const ANOTHER = '¡Recibido también! Ya el equipo está revisando tus pagos.'
const HAM_BREAD = { product: 'pan de jamón', quantity: 1, unitPriceUsd: 14 }

let t: TestDatabase
let a: SeededTenant
let app: FastifyInstance
let credentials: ChannelCredentials
let purchases: PurchaseReader
const model = new FakeReader()
const downloader = new FakeDownloader()
const sender = new FakeSender()
const cloudinary = new FakeMediaStore()
const who = { laura: '', carlos: '' }
let counter = 0
let phone = 584125000000
let sentBefore = 0

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a } = await seedTwoTenants(t.db))
  who.laura = await seedUser(t.db, 'Laura')
  who.carlos = await seedUser(t.db, 'Carlos')
  await seedMembership(t.db, a.tenantId, who.laura, { role: 'admin' })
  await seedMembership(t.db, a.tenantId, who.carlos)
  await t.db.insert(agentSettings).values({ tenantId: a.tenantId, enabled: true })
  credentials = testCredentials(t.db)
  await credentials.store(a.tenantId, a.channelAccountId, 'EAAG-token-a')
  purchases = new PurchaseReader(t.db, { model, platform }, { monthlyCap: 1000, log: silentLog })
  app = await buildTestApp(t.db, { sender, credentials, payments: { downloader, purchases }, mediaStores: { cloudinary, supabase: null } })
})
afterAll(async () => {
  await app.close()
  await t.close()
})
beforeEach(() => {
  model.items = null
  model.failsAfter = false
  model.results = []
  model.requests = []
  downloader.fails = false
  sentBefore = sender.sent.length
})

const sentBodies = () => sender.sent.slice(sentBefore).map((m) => ('body' in m ? m.body : ''))

/** The customer writes, or sends a photo with that text (null: without any). */
async function receives(from: string, body: string | null, type: 'text' | 'image' = 'text') {
  const n = ++counter
  const waMessageId = `wamid.pay.${n}`
  const waMediaId = type === 'image' ? `media-pay-${n}` : null
  const event = { kind: 'inbound_message' as const, phoneNumberId: a.phoneNumberId, waMessageId, timestamp: new Date(), from, profileName: 'Carla Medina', type, body, replyId: null, waMediaId }
  const { conversationId } = await withTenant(t.db, a.tenantId, (scope) => new IngestService().recordInbound(scope, a.channelAccountId, event))
  const [message] = await t.db.select({ id: messages.id }).from(messages).where(eq(messages.waMessageId, waMessageId))
  return { conversationId, messageId: message!.id, trigger: { conversationId, waMessageId, waMediaId, type, timestamp: event.timestamp } }
}

const businessSays = (conversationId: string, body: string) => t.db.insert(messages).values({ tenantId: a.tenantId, conversationId, direction: 'out', author: 'bot', type: 'text', body })
const collector = () => new ReceiptCollector(t.db, credentials, downloader, new BotDelivery(t.db, credentials, sender), silentLog, purchases)

/** A photo arrives and everything it starts finishes. */
async function photo(from: string, body: string | null) {
  const received = await receives(from, body, 'image')
  const taken = await collector().takes(a.tenantId, received.trigger)
  await purchases.idle()
  return { ...received, taken }
}

const ordersOf = (conversationId: string) => t.db.select().from(orders).where(eq(orders.conversationId, conversationId)).orderBy(orders.createdAt)
const linesOf = (orderId: string) => t.db.select({ ref: orderLines.productRef, name: orderLines.name, quantity: orderLines.quantity, cents: orderLines.unitPriceCents }).from(orderLines).where(eq(orderLines.orderId, orderId))
const reasonOf = async (id: string) => (await t.db.select({ reason: conversations.handoffReason }).from(conversations).where(eq(conversations.id, id)))[0]!.reason
const call = async (userId: string, method: 'GET' | 'PUT' | 'POST', path: string, payload?: object) =>
  app.inject({ method, url: `/api/tenants/${a.tenantId}${path}`, headers: await bearer(userId), ...(payload ? { payload } : {}) })
const newPhone = () => String(++phone)

describe('a payment without an order', () => {
  it('opens an order to review with what the chat says, answers the customer and calls a person', async () => {
    const from = newPhone()
    const { conversationId } = await receives(from, '¿Tienen pan de jamón?')
    await businessSays(conversationId, '¡Hola! Sí, tenemos pan de jamón a $14,00. ¿Te preparo uno?')
    model.items = [HAM_BREAD]
    const { taken } = await photo(from, 'Ya hice el pago móvil')
    expect(taken).toBe(true)

    const [order, ...others] = await ordersOf(conversationId)
    expect(others).toEqual([])
    expect(order).toMatchObject({ status: 'payment_review', origin: 'payment', customerName: 'Carla Medina', fulfillment: null, subtotalCents: 1400 })
    expect(await linesOf(order!.id)).toEqual([{ ref: 'hand', name: 'pan de jamón', quantity: 1, cents: 1400 }])
    expect(await t.db.select().from(orderReceipts).where(eq(orderReceipts.orderId, order!.id))).toHaveLength(1)
    expect(await reasonOf(conversationId)).toBe('payment_received')
    expect(sentBodies()).toEqual([FIRST])
    expect(model.requests[0]!.system).toContain('Ya hice el pago móvil')
  })

  it('one more payment is another order, answered too', async () => {
    const from = newPhone()
    const { conversationId } = await photo(from, 'Pagué un pan de jamón')
    await photo(from, 'Pagué otro pan de jamón más')
    expect(await ordersOf(conversationId)).toHaveLength(2)
    expect(sentBodies()).toEqual([FIRST, ANOTHER])
  })

  it('a second capture right after, without saying it is another payment, belongs to the first', async () => {
    const from = newPhone()
    const { conversationId } = await photo(from, 'Ya pagué')
    await photo(from, 'Comprobante')
    await photo(from, null)
    const [order, ...others] = await ordersOf(conversationId)
    expect(others).toEqual([])
    expect(await t.db.select().from(orderReceipts).where(eq(orderReceipts.orderId, order!.id))).toHaveLength(3)
  })

  it('a price the business never wrote, or a product nobody named, is left for a person', async () => {
    const from = newPhone()
    const { conversationId } = await receives(from, 'Quiero pan de jamón, te doy $5')
    await businessSays(conversationId, 'El pan de jamón cuesta $14')
    for (const item of [{ ...HAM_BREAD, unitPriceUsd: 5 }, { ...HAM_BREAD, product: 'torta de chocolate' }, { product: 'pan de jamón', quantity: 1 }]) {
      model.items = [HAM_BREAD, item]
      await photo(from, 'Pagué otro')
    }
    const all = await ordersOf(conversationId)
    expect(all).toHaveLength(3)
    for (const order of all) {
      expect(order.subtotalCents).toBe(0)
      expect(await linesOf(order.id)).toEqual([])
    }
  })

  it('what the model said before failing still counts, and a photo Meta does not give loses no payment', async () => {
    const from = newPhone()
    const { conversationId } = await receives(from, 'pan de jamón')
    await businessSays(conversationId, 'A $14')
    model.items = [HAM_BREAD]
    model.failsAfter = true
    downloader.fails = true
    expect((await photo(from, 'Ya pagué')).taken).toBe(true)
    const [order] = await ordersOf(conversationId)
    expect(order!.subtotalCents).toBe(1400)
    expect(sentBodies()).toEqual([FIRST])
  })

  it('a photo without text, or that talks about something else, is no payment', async () => {
    const from = newPhone()
    const plain = await photo(from, null)
    const cake = await photo(from, 'Quiero una torta así')
    expect([plain.taken, cake.taken]).toEqual([false, false])
    expect(await ordersOf(plain.conversationId)).toEqual([])
    expect(sentBodies()).toEqual([])
    // Neither while another payment is being reviewed.
    await photo(from, 'Ya pagué')
    expect((await photo(from, 'Así la quiero')).taken).toBe(false)
  })

  it('where the agent is off, only a person registers it', async () => {
    await t.db.update(agentSettings).set({ enabled: false }).where(eq(agentSettings.tenantId, a.tenantId))
    const { taken, conversationId } = await photo(newPhone(), 'Ya pagué')
    await t.db.update(agentSettings).set({ enabled: true }).where(eq(agentSettings.tenantId, a.tenantId))
    expect(taken).toBe(false)
    expect(await ordersOf(conversationId)).toEqual([])
  })
})

describe('completing and confirming it', () => {
  it('is not confirmed until it says what was bought; then the customer is told and the agent follows up', async () => {
    const { conversationId } = await photo(newPhone(), 'Ya pagué')
    const [order] = await ordersOf(conversationId)
    const refused = await call(who.laura, 'POST', `/orders/${order!.id}/confirm`)
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: 'order_without_lines' }])
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/status`, { status: 'done' })).statusCode).toBe(409)
    expect((await call(who.laura, 'GET', `/orders/${order!.id}`)).json()).toMatchObject({ origin: 'payment', currency: 'VES', fulfillment: null, lines: [], expectedAmount: null, receiptCount: 1 })

    const [product] = await t.db.insert(products).values({ tenantId: a.tenantId, name: 'Queso', saleUnit: 'kg', minQuantity: 0.5, quantityStep: 0.5, stockMode: 'units' }).returning({ id: products.id })
    const [variant] = await t.db.insert(productVariants).values({ tenantId: a.tenantId, productId: product!.id, name: 'Único', sku: 'QUESO', priceCents: 999, onHand: 10 }).returning({ id: productVariants.id })
    const [method] = await t.db.insert(paymentMethods).values({ tenantId: a.tenantId, type: 'zelle', name: 'Zelle', referenceRule: 'none', sortOrder: 0 }).returning({ id: paymentMethods.id })
    const cheese = { variantId: variant!.id, name: 'Queso', quantity: 1.5, unitPriceCents: 900 }
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/lines`, { lines: [{ ...cheese, quantity: 0.2 }] })).json()).toEqual({ error: 'order_quantity' })
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/lines`, { lines: [] })).statusCode).toBe(400)
    const body = { lines: [cheese, { name: 'Pan de jamón', quantity: 1, unitPriceCents: 1400 }], paymentMethodId: method!.id }
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/lines`, body)).statusCode).toBe(204)
    expect((await call(who.laura, 'GET', `/orders/${order!.id}`)).json()).toMatchObject({
      subtotalCents: 2750,
      paymentMethod: { name: 'Zelle' },
      currency: 'USD',
      expectedAmount: '27.50',
      lines: [{ variantId: variant!.id, saleUnit: 'kg', quantity: 1.5, unitPriceCents: 900 }, { variantId: null, name: 'Pan de jamón', saleUnit: 'unit' }],
    })

    sentBefore = sender.sent.length
    expect((await call(who.laura, 'POST', `/orders/${order!.id}/confirm`)).statusCode).toBe(200)
    expect(sentBodies()[0]).toContain('¡Listo, Carla! Tu pedido ha sido confirmado.')
    expect(await reasonOf(conversationId)).toBe('order_placed')
    const [stock] = await t.db.select({ onHand: productVariants.onHand }).from(productVariants).where(eq(productVariants.id, variant!.id))
    expect(stock!.onHand).toBe(8.5)
    // Sold: what was bought no longer changes.
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/lines`, body)).json()).toEqual({ error: 'order_not_editable' })
  })

  it('only whoever sees the conversation completes it, never an order the agent took', async () => {
    const { conversationId } = await photo(newPhone(), 'Ya pagué')
    const [order] = await ordersOf(conversationId)
    const body = { lines: [{ name: 'Torta', quantity: 1, unitPriceCents: 2500 }] }
    expect((await call(who.carlos, 'PUT', `/orders/${order!.id}/lines`, body)).statusCode).toBe(404)
    await seedAssignees(t.db, a.tenantId, conversationId, who.carlos)
    expect((await call(who.carlos, 'PUT', `/orders/${order!.id}/lines`, body)).statusCode).toBe(204)
    await t.db.update(orders).set({ origin: 'agent' }).where(eq(orders.id, order!.id))
    expect((await call(who.carlos, 'PUT', `/orders/${order!.id}/lines`, body)).statusCode).toBe(409)
  })

  it('«No es un pago» gives the chat back to the agent, and registering it again reopens the same order', async () => {
    const { conversationId, messageId } = await photo(newPhone(), 'Ya pagué')
    const [order] = await ordersOf(conversationId)
    expect((await call(who.laura, 'PUT', `/orders/${order!.id}/status`, { status: 'cancelled' })).statusCode).toBe(200)
    expect(await reasonOf(conversationId)).toBeNull()
    const again = await call(who.laura, 'POST', `/conversations/${conversationId}/messages/${messageId}/payment`)
    expect(again.json()).toEqual({ orderId: order!.id })
    expect((await ordersOf(conversationId)).map((o) => o.status)).toEqual(['payment_review'])
  })
})

describe('«Registrar como pago»', () => {
  const isPayment = async (conversationId: string, messageId: number) =>
    (await call(who.laura, 'GET', `/conversations/${conversationId}/messages`)).json<{ items: { id: number; isPayment: boolean }[] }>().items.find((m) => m.id === messageId)!.isPayment

  it('turns a photo without text into an order to review, once, telling the customer nothing', async () => {
    const { conversationId, messageId } = await photo(newPhone(), null)
    expect(await isPayment(conversationId, messageId)).toBe(false)
    const path = `/conversations/${conversationId}/messages/${messageId}/payment`
    const first = await call(who.laura, 'POST', path)
    expect(first.statusCode).toBe(200)
    expect((await call(who.laura, 'POST', path)).json()).toEqual(first.json())
    await purchases.idle()
    expect(await ordersOf(conversationId)).toHaveLength(1)
    expect(await isPayment(conversationId, messageId)).toBe(true)
    expect(sentBodies()).toEqual([])
  })

  it('takes our copy when Meta no longer has the photo', async () => {
    const { conversationId, messageId } = await photo(newPhone(), null)
    await cloudinary.put(`x/${messageId}`, 'image', { bytes: Buffer.from('our copy'), mimeType: 'image/webp' })
    await t.db.insert(messageMedia).values({ tenantId: a.tenantId, messageId, kind: 'image', status: 'stored', storage: 'cloudinary', objectKey: `obj/x/${messageId}` }).onConflictDoUpdate({ target: [messageMedia.tenantId, messageMedia.messageId], set: { status: 'stored', storage: 'cloudinary', objectKey: `obj/x/${messageId}` } })
    downloader.fails = true
    const { orderId } = (await call(who.laura, 'POST', `/conversations/${conversationId}/messages/${messageId}/payment`)).json<{ orderId: string }>()
    const { receipts } = (await call(who.laura, 'GET', `/orders/${orderId}`)).json<{ receipts: { mediaId: string }[] }>()
    expect((await call(who.laura, 'GET', `/orders/${orderId}/receipts/${receipts[0]!.mediaId}`)).body).toBe('our copy')
  })

  it('refuses a text, and hides conversations the person does not see', async () => {
    const { conversationId, messageId } = await receives(newPhone(), 'Hola')
    expect((await call(who.laura, 'POST', `/conversations/${conversationId}/messages/${messageId}/payment`)).json()).toEqual({ error: 'not_a_payment_file' })
    expect((await call(who.carlos, 'POST', `/conversations/${conversationId}/messages/${messageId}/payment`)).statusCode).toBe(404)
  })
})

describe('«Por atender»', () => {
  const waitingOf = async (conversationId: string) => (await call(who.laura, 'GET', `/conversations/${conversationId}`)).json<{ waiting: { kind: string; since: string; answered: boolean } | null }>().waiting
  const teamSays = (conversationId: string) => t.db.insert(messages).values({ tenantId: a.tenantId, conversationId, direction: 'out', author: 'staff', authorUserId: who.laura, type: 'text', body: 'Hola', createdAt: new Date(Date.now() + 1000) })

  it('a payment waits until it is reviewed, even answered', async () => {
    const { conversationId } = await photo(newPhone(), 'Ya pagué')
    expect(await waitingOf(conversationId)).toMatchObject({ kind: 'payment', answered: false })
    await teamSays(conversationId)
    expect(await waitingOf(conversationId)).toMatchObject({ kind: 'payment', answered: true })
    const [order] = await ordersOf(conversationId)
    await call(who.laura, 'PUT', `/orders/${order!.id}/status`, { status: 'cancelled' })
    expect(await waitingOf(conversationId)).toBeNull()
  })

  it('what the agent passed on waits until a person answers', async () => {
    const { conversationId } = await receives(newPhone(), 'Quiero hablar con alguien')
    // The agent still has its two minutes to answer.
    expect(await waitingOf(conversationId)).toBeNull()
    await businessSays(conversationId, 'Ya te confirmo')
    await t.db.update(conversations).set({ handoffAt: new Date(), handoffReason: 'customer_asked' }).where(eq(conversations.id, conversationId))
    expect(await waitingOf(conversationId)).toMatchObject({ kind: 'handoff', answered: false })
    await teamSays(conversationId)
    expect(await waitingOf(conversationId)).toBeNull()
  })

  it('a message nobody answered waits where the agent does not attend', async () => {
    const assigned = await receives(newPhone(), 'Hola')
    await seedAssignees(t.db, a.tenantId, assigned.conversationId, who.carlos)
    expect(await waitingOf(assigned.conversationId)).toMatchObject({ kind: 'message' })
    // The message everybody forgot is the newest one of its conversation, from five minutes ago.
    const old = await receives(newPhone(), 'Hola')
    await t.db.delete(messages).where(eq(messages.id, old.messageId))
    await t.db.insert(messages).values({ tenantId: a.tenantId, conversationId: old.conversationId, direction: 'in', author: 'customer', type: 'text', body: 'Hola', waMessageId: 'wamid.pay.old', createdAt: new Date(Date.now() - 5 * 60_000) })
    expect(await waitingOf(old.conversationId)).toMatchObject({ kind: 'message' })
    await call(who.laura, 'PUT', `/conversations/${old.conversationId}/status`, { status: 'resolved' })
    expect(await waitingOf(old.conversationId)).toBeNull()
  })
})
