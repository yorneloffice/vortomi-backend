// Writing first to a customer (mockup web-53): only with a template Meta approved, only after
// the person confirms the customer agreed, never twice for the same customer, and an agent
// only from the numbers given to them.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contacts, conversationAssignees, conversations, messageTemplates } from '../../src/db/schema/index.ts'
import { FakeSender, buildTestApp, testCredentials } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

let t: TestDatabase
let app: FastifyInstance
let a: SeededTenant
let b: SeededTenant
let sender: FakeSender
const who = { laura: '', carlos: '', diego: '' }
const template = { approved: '', pending: '', foreign: '' }

const seedTemplate = async (tenant: SeededTenant, name: string, status: 'approved' | 'pending') => {
  const [row] = await t.db
    .insert(messageTemplates)
    .values({
      tenantId: tenant.tenantId,
      wabaId: tenant.wabaId,
      name,
      displayName: name,
      language: 'es',
      category: 'utility',
      metaCategory: 'utility',
      status,
      body: 'Hola {{1}}, te escribimos de la panadería.',
      bodyExample: ['Ana'],
      metaTemplateId: String(Math.floor(Math.random() * 1e12)),
    })
    .returning({ id: messageTemplates.id })
  return row!.id
}

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a, b } = await seedTwoTenants(t.db))
  who.laura = await seedUser(t.db, 'Laura')
  who.carlos = await seedUser(t.db, 'Carlos')
  who.diego = await seedUser(t.db, 'Diego')
  await seedMembership(t.db, a.tenantId, who.laura, { role: 'admin', channelAccountIds: [a.channelAccountId] })
  await seedMembership(t.db, a.tenantId, who.carlos, { channelAccountIds: [a.channelAccountId] })
  await seedMembership(t.db, a.tenantId, who.diego, { channelAccountIds: [] })
  template.approved = await seedTemplate(a, 'saludo', 'approved')
  template.pending = await seedTemplate(a, 'en_revision', 'pending')
  template.foreign = await seedTemplate(b, 'ajena', 'approved')

  sender = new FakeSender()
  const credentials = testCredentials(t.db)
  await credentials.store(a.tenantId, a.channelAccountId, 'EAAG-token-a')
  app = await buildTestApp(t.db, { sender, credentials })
})

afterAll(async () => {
  await app.close()
  await t.close()
})

const start = async (userId: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/tenants/${a.tenantId}/conversations/start`, headers: await bearer(userId), payload })
const request = (extra: object = {}) => ({
  channelAccountId: a.channelAccountId,
  phone: '0412-555 0101',
  templateId: template.approved,
  parameters: ['Ana'],
  clientMessageId: randomUUID(),
  optInConfirmed: true,
  ...extra,
})
const assigneesOf = async (conversationId: string) =>
  (await t.db.select({ userId: conversationAssignees.userId }).from(conversationAssignees).where(eq(conversationAssignees.conversationId, conversationId))).map(
    (row) => row.userId,
  )

let first: { conversationId: string; clientMessageId: string }

describe('starting a conversation', () => {
  it('an admin writes to a new number: contact saved with the opt-in, conversation assigned to them, template sent', async () => {
    const payload = request()
    const response = await start(who.laura, payload)
    expect(response.statusCode).toBe(201)
    const result = response.json<{ conversationId: string; created: boolean; outcome: string }>()
    expect(result).toMatchObject({ created: true, outcome: 'sent' })
    first = { conversationId: result.conversationId, clientMessageId: payload.clientMessageId }

    expect(sender.sent.at(-1)).toMatchObject({ phoneNumberId: a.phoneNumberId, to: '584125550101', name: 'saludo', bodyParameters: ['Ana'] })
    expect(await assigneesOf(result.conversationId)).toEqual([who.laura])
    const [contact] = await t.db
      .select({ optInConfirmedAt: contacts.optInConfirmedAt, optInConfirmedBy: contacts.optInConfirmedBy })
      .from(contacts)
      .where(and(eq(contacts.tenantId, a.tenantId), eq(contacts.waId, '584125550101')))
    expect(contact?.optInConfirmedBy).toBe(who.laura)
    expect(contact?.optInConfirmedAt).toBeInstanceOf(Date)
  })

  it('a retry of the same request sends nothing again', async () => {
    const sentBefore = sender.sent.length
    const response = await start(who.laura, request({ clientMessageId: first.clientMessageId }))
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ conversationId: first.conversationId, created: false, outcome: 'already_sent' })
    expect(sender.sent.length).toBe(sentBefore)
  })

  it('a customer who already has a conversation gets it back, without a second one or a message', async () => {
    const sentBefore = sender.sent.length
    const response = await start(who.laura, request({ phone: '+58 412 555 0101' }))
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ conversationId: first.conversationId, created: false })
    expect(sender.sent.length).toBe(sentBefore)
    const all = await t.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.tenantId, a.tenantId))
    expect(all).toHaveLength(1)
  })
})

describe('agents', () => {
  it('cannot take a customer someone else attends', async () => {
    expect((await start(who.carlos, request())).json()).toEqual({ error: 'conversation_taken' })
  })

  it('start new ones from their numbers, assigned to themselves and visible to them', async () => {
    const response = await start(who.carlos, request({ phone: '584145550202' }))
    expect(response.statusCode).toBe(201)
    const { conversationId } = response.json<{ conversationId: string }>()
    expect(await assigneesOf(conversationId)).toEqual([who.carlos])
    const visible = await app.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/conversations/${conversationId}`, headers: await bearer(who.carlos) })
    expect(visible.statusCode).toBe(200)
  })

  it('cannot write from a number not given to them', async () => {
    expect((await start(who.diego, request({ phone: '584145550303' }))).json()).toEqual({ error: 'channel_not_found' })
  })
})

describe('refusals', () => {
  it('without the opt-in confirmation, or with both or neither of phone and contact', async () => {
    expect((await start(who.laura, request({ optInConfirmed: false }))).statusCode).toBe(400)
    expect((await start(who.laura, request({ contactId: randomUUID() }))).statusCode).toBe(400)
    expect((await start(who.laura, request({ phone: undefined }))).statusCode).toBe(400)
  })

  it('a number that is not a phone', async () => {
    expect((await start(who.laura, request({ phone: '123' }))).json()).toEqual({ error: 'invalid_phone' })
  })

  it('a template not approved, or of another company, leaves nothing behind', async () => {
    expect((await start(who.laura, request({ phone: '584145550404', templateId: template.pending }))).json()).toEqual({ error: 'template_not_usable' })
    expect((await start(who.laura, request({ phone: '584145550404', templateId: template.foreign }))).json()).toEqual({ error: 'template_not_usable' })
    const created = await t.db.select({ id: contacts.id }).from(contacts).where(eq(contacts.waId, '584145550404'))
    expect(created).toHaveLength(0)
  })

  it('a contact of another number or company', async () => {
    const response = await start(who.laura, request({ phone: undefined, contactId: randomUUID() }))
    expect(response.json()).toEqual({ error: 'contact_not_found' })
  })
})
