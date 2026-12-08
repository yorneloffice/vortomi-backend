// The console's work on a company that already exists (mockup web-55): connecting a number without
// Meta's button (also bringing back one the company took out keeping its history), inviting an admin,
// and changing the address a person signs in with, for every company they are in.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { channelAccounts, contacts, conversations, platformActivity, users } from '../../src/db/schema/index.ts'
import { FakeAccountEmails, FakeStaffAccounts, FakeWabaDirectory, buildTestApp } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

let t: TestDatabase
let a: SeededTenant
let b: SeededTenant
let app: FastifyInstance
const waba = new FakeWabaDirectory()
const emails = new FakeAccountEmails()
const sessions = new FakeStaffAccounts()
const who = { staff: '', laura: '', marta: '', otherStaff: '' }
const TOKEN = 'EAAtoken-0123456789-abcdef'
const NEW_WABA = '777000111'

const asStaff = async () => bearer(who.staff, { aal: 'aal2' })
const post = async (url: string, payload: object) => app.inject({ method: 'POST', url: `/api/platform/tenants/${url}`, headers: await asStaff(), payload })
const put = async (url: string, payload: object) => app.inject({ method: 'PUT', url: `/api/platform/tenants/${url}`, headers: await asStaff(), payload })
const actions = async (tenantId: string) =>
  (await t.db.select({ action: platformActivity.action }).from(platformActivity).where(eq(platformActivity.tenantId, tenantId))).map((r) => r.action)

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a, b } = await seedTwoTenants(t.db))
  who.staff = await seedUser(t.db, 'Soporte Vortomi', 'super_admin')
  who.otherStaff = await seedUser(t.db, 'Otro Soporte', 'super_admin')
  who.laura = await seedUser(t.db, 'Laura Méndez')
  who.marta = await seedUser(t.db, 'Marta Ruiz')
  await seedMembership(t.db, a.tenantId, who.laura, { role: 'admin', isOwner: true })
  await seedMembership(t.db, a.tenantId, who.marta, { role: 'agent' })
  await seedMembership(t.db, b.tenantId, who.marta, { role: 'agent' })
  await seedMembership(t.db, a.tenantId, who.otherStaff, { role: 'admin' })
  waba.accounts.set(NEW_WABA, [
    { phoneNumberId: '5550001', displayNumber: '+58 414-555-0199', verifiedName: 'Agua La Campiña', nameStatus: 'APPROVED' },
    { phoneNumberId: '5550002', displayNumber: '+58 412-555-0150', verifiedName: 'La Campiña Delivery', nameStatus: 'APPROVED' },
  ])
  waba.accounts.set(a.wabaId, [{ phoneNumberId: a.phoneNumberId, displayNumber: '+58 412-555-0101', verifiedName: 'Empresa A', nameStatus: 'APPROVED' }])
  app = await buildTestApp(t.db, { wabaDirectory: waba, accountEmails: emails, staffAccounts: sessions })
})
afterAll(async () => {
  await app.close()
  await t.close()
})

describe('«Conectar número» on a company already working', () => {
  it('connects a free number of the account, keeps the company live and records it', async () => {
    const res = await post(`${a.tenantId}/channels`, { wabaId: NEW_WABA, accessToken: TOKEN, phoneNumberId: '5550001', label: 'Delivery' })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ subscribed: true, revived: false })
    const [row] = await t.db.select().from(channelAccounts).where(eq(channelAccounts.phoneNumberId, '5550001'))
    expect(row).toMatchObject({ tenantId: a.tenantId, displayNumber: '+58 414-555-0199', label: 'Delivery', status: 'connected' })
    expect(await actions(a.tenantId)).toContain('channel.connected')
  })

  it('refuses a number already working here, and one of another company', async () => {
    const again = await post(`${a.tenantId}/channels`, { wabaId: NEW_WABA, accessToken: TOKEN, phoneNumberId: '5550001', label: 'Otra vez' })
    expect(again.statusCode).toBe(409)
    expect(again.json()).toMatchObject({ error: 'phone_number_taken' })
    // The same account cannot be used by two companies.
    const other = await post(`${b.tenantId}/channels`, { wabaId: NEW_WABA, accessToken: TOKEN, phoneNumberId: '5550002', label: 'Robado' })
    expect(other.json()).toMatchObject({ error: 'waba_taken' })
  })

  it('brings back a number the company took out keeping its history, with its conversations', async () => {
    const [contact] = await t.db.insert(contacts).values({ tenantId: a.tenantId, channelAccountId: a.channelAccountId, waId: '584125550009', displayName: 'José' }).returning({ id: contacts.id })
    await t.db.insert(conversations).values({ tenantId: a.tenantId, contactId: contact!.id })
    await t.db
      .update(channelAccounts)
      .set({ status: 'disconnected', statusReason: 'removed', removedBy: who.laura, statusChangedAt: new Date() })
      .where(eq(channelAccounts.id, a.channelAccountId))

    const lookup = await post(`${a.tenantId}/channels/lookup`, { wabaId: a.wabaId, accessToken: TOKEN })
    expect(lookup.json<{ numbers: object[] }>().numbers[0]).toMatchObject({ phoneNumberId: a.phoneNumberId, alreadyHere: false, removedHere: true, takenBy: null })

    const res = await post(`${a.tenantId}/channels`, { wabaId: a.wabaId, accessToken: TOKEN, phoneNumberId: a.phoneNumberId, label: 'Ventas' })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ id: a.channelAccountId, revived: true })
    const [row] = await t.db.select().from(channelAccounts).where(eq(channelAccounts.id, a.channelAccountId))
    expect(row).toMatchObject({ status: 'connected', statusReason: null, removedBy: null })
    const kept = await t.db.select({ id: conversations.id }).from(conversations).innerJoin(contacts, eq(contacts.id, conversations.contactId)).where(eq(contacts.channelAccountId, a.channelAccountId))
    expect(kept).toHaveLength(1)
  })
})

describe('«Invitar persona»', () => {
  it('invites an admin who sees every working number of the company, never a removed one', async () => {
    const [removed] = await t.db
      .insert(channelAccounts)
      .values({ tenantId: a.tenantId, wabaId: NEW_WABA, phoneNumberId: '5550003', displayNumber: '+58 424-555-0177', label: 'Vieja', status: 'disconnected', statusReason: 'removed' })
      .returning({ id: channelAccounts.id })
    const res = await post(`${a.tenantId}/invitations`, { name: 'José Pérez', email: ' Jose.Perez@Gmail.com ' })
    expect(res.statusCode).toBe(201)
    const detail = (await app.inject({ method: 'GET', url: `/api/platform/tenants/${a.tenantId}`, headers: await asStaff() })).json<{
      invitations: { email: string; role: string; channelAccountIds: string[] }[]
    }>()
    const invitation = detail.invitations.find((i) => i.email === 'jose.perez@gmail.com')
    expect(invitation?.role).toBe('admin')
    expect(invitation?.channelAccountIds).not.toContain(removed!.id)
    expect(invitation?.channelAccountIds).toContain(a.channelAccountId)
    expect(await actions(a.tenantId)).toContain('tenant.admin_invited')
  })
})

describe('«Cambiar correo»', () => {
  it('changes the address of the account, ends its sessions and records it', async () => {
    sessions.sessionList = [
      { id: randomUUID(), userId: who.marta, userAgent: null, ip: null, createdAt: new Date(), lastActiveAt: new Date() },
      { id: randomUUID(), userId: who.laura, userAgent: null, ip: null, createdAt: new Date(), lastActiveAt: new Date() },
    ]
    const res = await put(`${a.tenantId}/members/${who.marta}/email`, { email: ' Marta.Ruiz.Campina@Gmail.com ' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ email: 'marta.ruiz.campina@gmail.com', sessionsEnded: 1 })
    expect(emails.emailOf.get(who.marta)).toBe('marta.ruiz.campina@gmail.com')
    const [row] = await t.db.select({ email: users.email }).from(users).where(eq(users.id, who.marta))
    expect(row!.email).toBe('marta.ruiz.campina@gmail.com')
    // Laura's session is untouched.
    expect(sessions.sessionList.map((s) => s.userId)).toEqual([who.laura])
    expect(await actions(a.tenantId)).toContain('tenant.member_email_changed')
  })

  it('refuses an address another account has, here or only in Supabase', async () => {
    // Another person of Vortomi, of any company.
    await seedUser(t.db, 'Pedro Gil')
    const ours = await put(`${a.tenantId}/members/${who.marta}/email`, { email: 'pedro.gil@example.com' })
    expect(ours.statusCode).toBe(409)
    expect(ours.json()).toMatchObject({ error: 'email_taken' })
    emails.taken.add('nadie@example.com')
    expect((await put(`${a.tenantId}/members/${who.marta}/email`, { email: 'nadie@example.com' })).json()).toMatchObject({ error: 'email_taken' })
    const [still] = await t.db.select({ email: users.email }).from(users).where(eq(users.id, who.marta))
    expect(still!.email).toBe('marta.ruiz.campina@gmail.com')
  })

  it('never for our own team, nor for someone outside the company, nor with a bad address', async () => {
    expect((await put(`${a.tenantId}/members/${who.otherStaff}/email`, { email: 'otro@example.com' })).json()).toMatchObject({ error: 'member_is_staff' })
    expect((await put(`${b.tenantId}/members/${who.laura}/email`, { email: 'laura2@example.com' })).statusCode).toBe(404)
    expect((await put(`${a.tenantId}/members/${who.laura}/email`, { email: 'no-es-correo' })).statusCode).toBe(400)
  })

  it('only our team, with its second factor', async () => {
    const res = await app.inject({ method: 'PUT', url: `/api/platform/tenants/${a.tenantId}/members/${who.marta}/email`, headers: await bearer(who.laura), payload: { email: 'x@example.com' } })
    expect(res.statusCode).toBe(403)
    const [row] = await t.db.select({ email: users.email }).from(users).where(and(eq(users.id, who.marta)))
    expect(row!.email).toBe('marta.ruiz.campina@gmail.com')
  })

  it('says so when the server cannot change addresses', async () => {
    const bare = await buildTestApp(t.db, { wabaDirectory: waba, accountEmails: null })
    const res = await bare.inject({ method: 'PUT', url: `/api/platform/tenants/${a.tenantId}/members/${who.marta}/email`, headers: await asStaff(), payload: { email: 'otra.marta@example.com' } })
    await bare.close()
    expect(res.statusCode).toBe(503)
    expect(res.json()).toMatchObject({ error: 'email_change_unavailable' })
  })
})
