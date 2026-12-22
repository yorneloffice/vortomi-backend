// A brand-new company works without a number (decided 22 Dec 2026): our console signs it up and
// invites its owner, who enters the whole panel at once and connects the WhatsApp later, in
// Canales y equipo. Its days to choose a plan start with that first number, not before.
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { companyTrials, tenants } from '../../src/db/schema/index.ts'
import type { BusinessTokenExchange, TokenGrant } from '../../src/modules/whatsapp/meta-oauth.client.ts'
import { FakeWabaDirectory, buildTestApp } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

const APP_ID = '1167128472338629'
const WABA = '300000000000021'
const NUMBER = '400000000000021'

class FakeExchange implements BusinessTokenExchange {
  readonly appId = APP_ID
  readonly grant: TokenGrant = { appId: APP_ID, valid: true, expiresAt: new Date('2027-01-15T12:00:00Z'), wabaIds: [WABA] }
  exchangeCode(): Promise<string> {
    return Promise.resolve('EAAG-owner-token-0123456789-abcdef')
  }
  inspect(): Promise<TokenGrant> {
    return Promise.resolve(this.grant)
  }
}

const company = {
  name: 'Ferretería El Tornillo',
  businessType: 'hardware',
  city: 'Valencia',
  plan: 'basic',
  legalName: 'El Tornillo, C.A.',
  taxId: 'J-41234567-8',
  fiscalAddress: 'Av. Bolívar, Valencia',
}

let t: TestDatabase
let app: FastifyInstance
let other: SeededTenant
const waba = new FakeWabaDirectory()
const who = { staff: '', owner: '', agent: '' }
let tenantId = ''

const console_ = async (method: 'POST' | 'GET', path: string, payload?: object) =>
  app.inject({ method, url: `/api/platform${path}`, headers: await bearer(who.staff, { aal: 'aal2' }), ...(payload ? { payload } : {}) })
const panel = async (method: 'GET' | 'POST', path: string, userId = who.owner, payload?: object) =>
  app.inject({ method, url: `/api/tenants/${tenantId}${path}`, headers: await bearer(userId), ...(payload ? { payload } : {}) })
const trialOf = async (id: string) => (await t.db.select({ endsOn: companyTrials.endsOn }).from(companyTrials).where(eq(companyTrials.tenantId, id)))[0]?.endsOn ?? null
const statusOf = async (id: string) => (await t.db.select({ status: tenants.status }).from(tenants).where(eq(tenants.id, id)))[0]!.status

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ b: other } = await seedTwoTenants(t.db))
  who.staff = await seedUser(t.db, 'Yornel', 'super_admin')
  who.owner = await seedUser(t.db, 'Pedro')
  who.agent = await seedUser(t.db, 'Carla')
  waba.accounts.set(WABA, [{ phoneNumberId: NUMBER, displayNumber: '+58 412-555-0188', verifiedName: 'El Tornillo', nameStatus: 'APPROVED' }])
  waba.onBusinessApp.add(NUMBER)
  app = await buildTestApp(t.db, {
    wabaDirectory: waba,
    signup: { exchange: new FakeExchange(), launch: { appId: APP_ID, configId: '3023822601294020', graphVersion: 'v27.0' } },
  })
  tenantId = (await console_('POST', '/tenants', company)).json<{ id: string }>().id
})

afterAll(async () => {
  await app.close()
  await t.close()
})

describe('our console signs the company up without a number', () => {
  it('invites the owner as admin and the company is live, with no trial running yet', async () => {
    const invited = await console_('POST', `/tenants/${tenantId}/owner-invitation`, { name: 'Pedro Ramírez', email: 'pedro@example.com' })
    expect(invited.statusCode).toBe(201)
    const body = invited.json<{ token: string; role: string }>()
    expect(body.role).toBe('admin')
    expect(body.token.length).toBeGreaterThan(20)
    expect(await statusOf(tenantId)).toBe('active')
    expect(await trialOf(tenantId)).toBeNull()
  })

  it('only from a draft without a number: not twice, not a working company', async () => {
    expect((await console_('POST', `/tenants/${tenantId}/owner-invitation`, { name: 'Otro', email: 'otro@example.com' })).json()).toEqual({ error: 'not_a_draft' })
    expect((await console_('POST', `/tenants/${other.tenantId}/owner-invitation`, { name: 'Otro', email: 'otro@example.com' })).json()).toEqual({ error: 'not_a_draft' })
  })
})

describe('before it has a number', () => {
  beforeAll(async () => {
    // As if the owner accepted the invitation (the accept flow itself is tested in team tests).
    await seedMembership(t.db, tenantId, who.owner, { role: 'admin' })
    await seedMembership(t.db, tenantId, who.agent, { role: 'agent' })
  })

  it('the owner gets what opens Meta\'s window', async () => {
    expect((await panel('GET', '/channels/signup')).json()).toMatchObject({ available: true, appId: APP_ID })
  })

  it('the whole panel opens, and only an admin may connect a number', async () => {
    for (const path of ['/me', '/team', '/channels', '/conversations', '/settings', '/templates']) expect((await panel('GET', path)).statusCode, path).toBe(200)
    expect((await panel('GET', '/channels/signup', who.agent)).json()).toEqual({ error: 'admin_required' })
  })

  it('a plain draft stays closed to its people', async () => {
    const draft = (await console_('POST', '/tenants', { ...company, name: 'Borrador' })).json<{ id: string }>().id
    await seedMembership(t.db, draft, who.owner, { role: 'admin' })
    const asked = await app.inject({ method: 'GET', url: `/api/tenants/${draft}/channels/signup`, headers: await bearer(who.owner) })
    expect(asked.json()).toEqual({ error: 'company_unavailable' })
  })
})

describe('connecting the first number', () => {
  it('adds it and starts the days to choose a plan', async () => {
    const connected = await panel('POST', '/channels/signup', who.owner, { code: 'good-owner-code', wabaId: WABA, phoneNumberId: NUMBER })
    expect(connected.statusCode).toBe(201)
    expect(connected.json()).toMatchObject({ coexistence: true, displayNumber: '+58 412-555-0188' })
    expect(await trialOf(tenantId)).not.toBeNull()
  })

  it('connecting it again never restarts them', async () => {
    await t.db.update(companyTrials).set({ endsOn: '2026-12-01' }).where(eq(companyTrials.tenantId, tenantId))
    expect((await panel('POST', '/channels/signup', who.owner, { code: 'good-owner-code-2', wabaId: WABA, phoneNumberId: NUMBER })).statusCode).toBe(201)
    expect(await trialOf(tenantId)).toBe('2026-12-01')
  })
})

describe('suspending and opening again', () => {
  it('a company without a number can be opened again, and its trial still waits', async () => {
    const bare = (await console_('POST', '/tenants', { ...company, name: 'Sin Número' })).json<{ id: string }>().id
    await console_('POST', `/tenants/${bare}/owner-invitation`, { name: 'Ana', email: 'ana@example.com' })
    for (const status of ['suspended', 'active']) {
      const changed = await app.inject({ method: 'PUT', url: `/api/platform/tenants/${bare}/status`, headers: await bearer(who.staff, { aal: 'aal2' }), payload: { status } })
      expect(changed.statusCode).toBeLessThan(300)
    }
    expect(await statusOf(bare)).toBe('active')
    expect(await trialOf(bare)).toBeNull()
  })
})
