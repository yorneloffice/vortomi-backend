// A company takes one of its numbers out of Vortomi (mockup web-54). Keeping its conversations leaves
// them as read-only history and the number as «Desconectado por la empresa»; deleting them takes the
// contacts, chats, notes and files away for good and frees the number, while its orders stay without
// their chat. Only the company's admins (or our team, from the console) can do it, typing the
// number's last 4 digits.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  channelAccounts,
  channelAppChecks,
  channelCredentials,
  contactStageEvents,
  contactTags,
  contacts,
  conversations,
  invitations,
  membershipChannels,
  messageMedia,
  messages,
  notes,
  orders,
  pipelineStages,
  platformActivity,
  tags,
} from '../../src/db/schema/index.ts'
import { ChannelDirectory } from '../../src/modules/tenancy/channel-directory.ts'
import { FakeWabaDirectory, buildTestApp, testCredentials } from '../helpers/app.ts'
import { bearer, seedAssignees, seedMembership, seedUser } from '../helpers/auth.ts'
import { dbError } from '../helpers/db-error.ts'
import { FakeMediaStore } from '../helpers/media-store.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTenant, seedTwoTenants } from '../helpers/tenants.ts'

let t: TestDatabase
let a: SeededTenant
let b: SeededTenant
let app: FastifyInstance
const waba = new FakeWabaDirectory()
const cloudinary = new FakeMediaStore()
const supabase = new FakeMediaStore()
const who = { admin: '', agent: '', staff: '' }

// The seeded numbers show as +58 412-555-0101.
const DIGITS = '0101'

const disconnect = async (tenantId: string, channelId: string, userId: string, body: object) =>
  app.inject({ method: 'POST', url: `/api/tenants/${tenantId}/channels/${channelId}/disconnect`, headers: await bearer(userId), payload: body })

/** A customer of that number with everything a chat gathers: messages and files, a note, a tag, a stage, an order. */
async function seedCustomer(tenant: SeededTenant, waId: string) {
  const [stage] = await t.db.insert(pipelineStages).values({ tenantId: tenant.tenantId, name: `Etapa ${waId}`, color: '#22aa55', position: 0 }).returning({ id: pipelineStages.id })
  const [contact] = await t.db
    .insert(contacts)
    .values({ tenantId: tenant.tenantId, channelAccountId: tenant.channelAccountId, waId, displayName: 'María', stageId: stage!.id })
    .returning({ id: contacts.id })
  const [tag] = await t.db.insert(tags).values({ tenantId: tenant.tenantId, name: `Cliente ${waId}` }).returning({ id: tags.id })
  await t.db.insert(contactTags).values({ tenantId: tenant.tenantId, contactId: contact!.id, tagId: tag!.id })
  const [conversation] = await t.db.insert(conversations).values({ tenantId: tenant.tenantId, contactId: contact!.id }).returning({ id: conversations.id })
  const conversationId = conversation!.id
  const [photo, document] = await t.db
    .insert(messages)
    .values([
      { tenantId: tenant.tenantId, conversationId, waMessageId: `wamid.${waId}.1`, direction: 'in', author: 'customer', type: 'image' },
      { tenantId: tenant.tenantId, conversationId, waMessageId: `wamid.${waId}.2`, direction: 'in', author: 'customer', type: 'document' },
    ])
    .returning({ id: messages.id })
  await t.db.insert(messageMedia).values([
    { tenantId: tenant.tenantId, messageId: photo!.id, kind: 'image', status: 'stored', storage: 'cloudinary', objectKey: `vortomi/${waId}/photo` },
    { tenantId: tenant.tenantId, messageId: document!.id, kind: 'document', status: 'stored', storage: 'supabase', objectKey: `${waId}/doc.pdf` },
  ])
  cloudinary.kept.set(`vortomi/${waId}/photo`, { kind: 'image', file: { bytes: Buffer.from('x'), mimeType: 'image/jpeg' } })
  supabase.kept.set(`${waId}/doc.pdf`, { kind: 'document', file: { bytes: Buffer.from('x'), mimeType: 'application/pdf' } })
  await t.db.insert(notes).values({ tenantId: tenant.tenantId, conversationId, authorUserId: who.admin, body: 'Pidió factura' })
  const [order] = await t.db
    .insert(orders)
    .values({ tenantId: tenant.tenantId, conversationId, code: `P-${waId.slice(-6)}`, sourceKey: `wamid.${waId}.1`, customerName: 'María', fulfillment: 'pickup', subtotalCents: 500 })
    .returning({ id: orders.id })
  return { contactId: contact!.id, conversationId, orderId: order!.id }
}

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a, b } = await seedTwoTenants(t.db))
  who.admin = await seedUser(t.db, 'Laura Méndez')
  who.agent = await seedUser(t.db, 'Carla')
  who.staff = await seedUser(t.db, 'Soporte Vortomi', 'super_admin')
  await seedMembership(t.db, a.tenantId, who.admin, { role: 'admin' })
  await seedMembership(t.db, a.tenantId, who.agent, { role: 'agent', channelAccountIds: [a.channelAccountId] })
  const credentials = testCredentials(t.db)
  await credentials.store(a.tenantId, a.channelAccountId, 'token-of-a-0123456789')
  await credentials.store(b.tenantId, b.channelAccountId, 'token-of-b-0123456789')
  app = await buildTestApp(t.db, { credentials, wabaDirectory: waba, mediaStores: { cloudinary, supabase } })
})
afterAll(async () => {
  await app.close()
  await t.close()
})

describe('who may take a number out', () => {
  it('only an admin of the company, typing the last 4 digits of that number', async () => {
    expect((await disconnect(a.tenantId, a.channelAccountId, who.agent, { history: 'keep', lastDigits: DIGITS })).json()).toMatchObject({ error: 'admin_required' })
    const wrong = await disconnect(a.tenantId, a.channelAccountId, who.admin, { history: 'keep', lastDigits: '9999' })
    expect(wrong.statusCode).toBe(422)
    expect(wrong.json()).toMatchObject({ error: 'channel_digits_mismatch' })
    // Another company's number is not found from this one.
    expect((await disconnect(a.tenantId, b.channelAccountId, who.admin, { history: 'keep', lastDigits: DIGITS })).statusCode).toBe(404)
    const [still] = await t.db.select({ status: channelAccounts.status }).from(channelAccounts).where(eq(channelAccounts.id, a.channelAccountId))
    expect(still!.status).toBe('connected')
  })
})

describe('keeping its conversations', () => {
  let kept: Awaited<ReturnType<typeof seedCustomer>>

  beforeAll(async () => {
    kept = await seedCustomer(a, '584125550001')
    await seedAssignees(t.db, a.tenantId, kept.conversationId, who.agent)
    await t.db.insert(channelAppChecks).values({ channelAccountId: a.channelAccountId, tenantId: a.tenantId, apps: [], checkedAt: new Date() })
  })

  it('leaves the number «Desconectado por la empresa», forgets its token and stops our app receiving it', async () => {
    const response = await disconnect(a.tenantId, a.channelAccountId, who.admin, { history: 'keep', lastDigits: DIGITS })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ history: 'keep', unsubscribed: true })
    expect(waba.unsubscribed).toEqual([a.wabaId])

    const [row] = await t.db.select().from(channelAccounts).where(eq(channelAccounts.id, a.channelAccountId))
    expect(row).toMatchObject({ status: 'disconnected', statusReason: 'removed', removedBy: who.admin })
    expect(row!.statusChangedAt).toBeInstanceOf(Date)
    expect(await t.db.select().from(channelCredentials).where(eq(channelCredentials.channelAccountId, a.channelAccountId))).toEqual([])
    expect(await t.db.select().from(channelAppChecks).where(eq(channelAppChecks.channelAccountId, a.channelAccountId))).toEqual([])
  })

  it('the panel shows who did it; the conversation, its order and its files stay', async () => {
    const list = await app.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/channels`, headers: await bearer(who.agent) })
    expect(list.json<{ items: object[] }>().items[0]).toMatchObject({ status: 'disconnected', statusReason: 'removed', removedByName: 'Laura Méndez' })
    expect(await t.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, kept.conversationId))).toHaveLength(1)
    expect((await t.db.select({ id: orders.id, conversationId: orders.conversationId }).from(orders).where(eq(orders.id, kept.orderId)))[0]!.conversationId).toBe(kept.conversationId)
    expect(cloudinary.removed).toEqual([])
  })

  it('nothing more is sent or received on it', async () => {
    const send = await app.inject({
      method: 'POST',
      url: `/api/tenants/${a.tenantId}/conversations/${kept.conversationId}/messages`,
      headers: await bearer(who.admin),
      payload: { body: 'Hola', clientMessageId: randomUUID() },
    })
    expect(send.statusCode).toBe(409)
    expect(send.json()).toMatchObject({ error: 'channel_removed' })
    // Its events are dropped quietly: the route says so, and the console gets no alert.
    expect(await new ChannelDirectory(t.db).resolve(a.phoneNumberId)).toMatchObject({ tenantId: a.tenantId, removed: true })
    const alerts = await app.inject({ method: 'GET', url: '/api/platform/alerts', headers: await bearer(who.staff, { aal: 'aal2' }) })
    expect(JSON.stringify(alerts.json())).not.toContain(`${a.channelAccountId}:disconnected`)
  })

  it('cannot be kept twice, but its history can still be deleted later', async () => {
    const again = await disconnect(a.tenantId, a.channelAccountId, who.admin, { history: 'keep', lastDigits: DIGITS })
    expect(again.statusCode).toBe(409)
    expect(again.json()).toMatchObject({ error: 'channel_already_removed' })
  })
})

describe('deleting its conversations', () => {
  let gone: Awaited<ReturnType<typeof seedCustomer>>
  let invitationId: string

  beforeAll(async () => {
    gone = await seedCustomer(a, '584125550002')
    // Moved along the pipeline: its history is append-only, except for this purge.
    const [later] = await t.db.insert(pipelineStages).values({ tenantId: a.tenantId, name: 'Ganado', color: '#2255aa', position: 1 }).returning({ id: pipelineStages.id })
    await t.db.update(contacts).set({ stageId: later!.id }).where(eq(contacts.id, gone.contactId))
    const [invitation] = await t.db
      .insert(invitations)
      .values({ tenantId: a.tenantId, email: 'nuevo@example.com', name: 'Nuevo', role: 'agent', channelAccountIds: [a.channelAccountId], tokenHash: 'h'.repeat(64), expiresAt: new Date(Date.now() + 86_400_000), invitedBy: who.admin })
      .returning({ id: invitations.id })
    invitationId = invitation!.id
  })

  it('deletes contacts, chats, notes, stage moves and files; the orders stay without their chat', async () => {
    const response = await disconnect(a.tenantId, a.channelAccountId, who.admin, { history: 'delete', lastDigits: DIGITS })
    expect(response.statusCode).toBe(200)
    // Already out (kept before): Meta was told then, not again.
    expect(response.json()).toEqual({ history: 'delete', unsubscribed: false })

    expect(await t.db.select().from(channelAccounts).where(eq(channelAccounts.id, a.channelAccountId))).toEqual([])
    expect(await t.db.select().from(contacts).where(eq(contacts.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(conversations).where(eq(conversations.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(messages).where(eq(messages.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(messageMedia).where(eq(messageMedia.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(notes).where(eq(notes.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(contactStageEvents).where(eq(contactStageEvents.tenantId, a.tenantId))).toEqual([])
    expect(await t.db.select().from(membershipChannels).where(eq(membershipChannels.tenantId, a.tenantId))).toEqual([])
    const [invitation] = await t.db.select({ ids: invitations.channelAccountIds }).from(invitations).where(eq(invitations.id, invitationId))
    expect(invitation!.ids).toEqual([])

    const left = await t.db.select({ id: orders.id, conversationId: orders.conversationId }).from(orders).where(eq(orders.tenantId, a.tenantId))
    expect(left.map((o) => o.conversationId)).toEqual([null, null])
    expect(cloudinary.removed.sort()).toEqual(['vortomi/584125550001/photo', 'vortomi/584125550002/photo'])
    expect(supabase.removed.sort()).toEqual(['584125550001/doc.pdf', '584125550002/doc.pdf'])
  })

  it('admins still see those orders; agents, who saw them through the chat, no longer do', async () => {
    const admin = await app.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/orders`, headers: await bearer(who.admin) })
    expect(admin.json<{ items: { conversationId: string | null; contactName: string | null }[] }>().items.map((o) => [o.conversationId, o.contactName])).toEqual([
      [null, null],
      [null, null],
    ])
    const detail = await app.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/orders/${gone.orderId}`, headers: await bearer(who.admin) })
    expect(detail.json()).toMatchObject({ customerName: 'María', conversationId: null })
    const agent = await app.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/orders`, headers: await bearer(who.agent) })
    expect(agent.json<{ items: object[] }>().items).toEqual([])
  })

  it('the number is free: another company may connect it', async () => {
    await t.db.insert(channelAccounts).values({ tenantId: b.tenantId, wabaId: b.wabaId, phoneNumberId: a.phoneNumberId, displayNumber: '+58 412-555-0101', label: 'Nuevo' })
    expect(await new ChannelDirectory(t.db).resolve(a.phoneNumberId)).toMatchObject({ tenantId: b.tenantId, removed: false })
  })

  it('the pipeline history is still append-only for everyone else', async () => {
    const c = await seedTenant(t.db, 'Empresa C', '1555000333')
    const [stage] = await t.db.insert(pipelineStages).values({ tenantId: c.tenantId, name: 'Nueva', color: '#aa2255', position: 0 }).returning({ id: pipelineStages.id })
    await t.db.insert(contacts).values({ tenantId: c.tenantId, channelAccountId: c.channelAccountId, waId: '584125550009', stageId: stage!.id })
    expect(await dbError(t.db.delete(contactStageEvents).where(eq(contactStageEvents.tenantId, c.tenantId)))).toMatch(/append-only/)
  })
})

describe('from the console', () => {
  it('our team takes a company’s number out for it, and it is recorded', async () => {
    const response = await disconnect(b.tenantId, b.channelAccountId, who.staff, { history: 'delete', lastDigits: DIGITS })
    // Our team is no member of the company: its panel route is closed to them; the console's is not.
    expect(response.statusCode).toBe(403)
    const console = await app.inject({
      method: 'POST',
      url: `/api/platform/tenants/${b.tenantId}/channels/${b.channelAccountId}/disconnect`,
      headers: await bearer(who.staff, { aal: 'aal2' }),
      payload: { history: 'delete', lastDigits: DIGITS },
    })
    expect(console.statusCode).toBe(200)
    // Another number of B (the one connected above) still uses that account: our app keeps receiving it.
    expect(console.json()).toEqual({ history: 'delete', unsubscribed: false })
    expect(await t.db.select().from(channelAccounts).where(eq(channelAccounts.id, b.channelAccountId))).toEqual([])
    const activity = await t.db.select({ action: platformActivity.action }).from(platformActivity).where(and(eq(platformActivity.tenantId, b.tenantId), eq(platformActivity.actorUserId, who.staff)))
    expect(activity).toEqual([{ action: 'channel.removed' }])
  })
})
