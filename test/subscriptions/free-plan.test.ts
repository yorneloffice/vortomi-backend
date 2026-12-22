// The free plan every new company gets (documentations/18, mockup web-57): the console configures
// it; a company keeps the one it got; its days start with its first number.
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { channelAccounts, companyTrials, platformSettings } from '../../src/db/schema/index.ts'
import { setBillingEnforcement } from '../../src/modules/subscriptions/billing-enforcement.ts'
import { startFreePlan } from '../../src/modules/subscriptions/free-plan.ts'
import { addDays, caracasToday } from '../../src/modules/subscriptions/subscription-rules.ts'
import { companyIsActive } from '../../src/modules/tenancy/company-status.ts'
import { withTenant } from '../../src/modules/tenancy/tenant-scope.ts'
import { buildTestApp } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'

let t: TestDatabase
let app: FastifyInstance
const who = { staff: '', owner: '' }
const today = caracasToday()
const company = { businessType: 'hardware', city: 'Caracas', plan: 'basic', legalName: 'Prueba, C.A.', taxId: 'J-41234567-8', fiscalAddress: 'Av. Bolívar, Caracas' }
const free = { enabled: true, name: 'Gratis', days: 7, benefits: ['Todo el panel de Vortomi', 'Agente que responde a tus clientes'] }

const console_ = async (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object, userId = who.staff, aal: 'aal1' | 'aal2' = 'aal2') =>
  app.inject({ method, url: `/api/platform${path}`, headers: await bearer(userId, { aal }), ...(payload ? { payload } : {}) })
const save = (change: object) => console_('PUT', '/free-plan', { ...free, ...change })

/** A company signed up without a number, with its owner inside. */
async function signUp(name: string): Promise<string> {
  const { id } = (await console_('POST', '/tenants', { ...company, name })).json<{ id: string }>()
  expect((await console_('POST', `/tenants/${id}/owner-invitation`, { name: 'Ana', email: 'ana@example.com' })).statusCode).toBe(201)
  await seedMembership(t.db, id, who.owner, { role: 'admin' })
  return id
}
const suscripcion = async (id: string) => (await app.inject({ method: 'GET', url: `/api/tenants/${id}/subscription`, headers: await bearer(who.owner) })).json<Record<string, unknown>>()
const row = async (id: string) =>
  (await console_('GET', '/subscriptions')).json<{ items: { tenantId: string; state: string; freePlan: object | null }[] }>().items.find((r) => r.tenantId === id)!

beforeAll(async () => {
  t = await createTestDatabase()
  who.staff = await seedUser(t.db, 'Yornel', 'super_admin')
  who.owner = await seedUser(t.db, 'Ana')
  app = await buildTestApp(t.db)
})
afterEach(async () => {
  setBillingEnforcement(false)
  await save({})
})
afterAll(async () => {
  await app.close()
  await t.close()
})

describe('its settings', () => {
  it('are 7 days until the console changes them, and only a super admin with the second factor does', async () => {
    expect((await console_('GET', '/free-plan')).json()).toEqual(free)
    expect((await console_('GET', '/free-plan', undefined, who.owner)).json()).toEqual({ error: 'platform_admin_required' })
    expect((await console_('PUT', '/free-plan', free, who.staff, 'aal1')).json()).toEqual({ error: 'second_factor_required' })
    expect((await save({ name: '  Inicio ', days: null, benefits: [] })).json()).toEqual({ enabled: true, name: 'Inicio', days: null, benefits: [] })
    expect((await console_('GET', '/free-plan')).json()).toMatchObject({ name: 'Inicio', days: null })
  })

  it('refuse days out of range and an empty name', async () => {
    for (const bad of [{ days: 0 }, { days: 366 }, { days: 1.5 }, { name: ' ' }, { benefits: [''] }]) expect((await save(bad)).json(), JSON.stringify(bad)).toEqual({ error: 'invalid_request' })
  })

  it('never reach a company\'s own code', async () => {
    const id = await signUp('Curiosa')
    await expect(withTenant(t.db, id, (scope) => scope.tx.select().from(platformSettings))).rejects.toThrow()
  })
})

describe('a new company', () => {
  it('has it from its sign-up; its days wait for the first number', async () => {
    const id = await signUp('Caprichos')
    expect(await suscripcion(id)).toMatchObject({ subscription: null, trialEndsOn: null, freePlan: { name: 'Gratis', days: 7, benefits: free.benefits } })
    expect(await row(id)).toMatchObject({ state: 'none', freePlan: { name: 'Gratis', days: 7, endsOn: null } })
    expect((await console_('GET', `/tenants/${id}/subscription`)).json()).toMatchObject({ subscription: null, freePlan: { name: 'Gratis', endsOn: null } })
    await startFreePlan(t.db, id)
    expect((await suscripcion(id)).trialEndsOn).toBe(addDays(today, 6))
    // Another number later starts nothing again.
    await startFreePlan(t.db, id, addDays(today, 3))
    expect((await suscripcion(id)).trialEndsOn).toBe(addDays(today, 6))
  })

  it('keeps the one it got when the settings change', async () => {
    const before = await signUp('Primera')
    await save({ name: 'Inicio', days: 30 })
    const after = await signUp('Segunda')
    for (const id of [before, after]) await startFreePlan(t.db, id)
    expect(await suscripcion(before)).toMatchObject({ trialEndsOn: addDays(today, 6), freePlan: { name: 'Gratis' } })
    expect(await suscripcion(after)).toMatchObject({ trialEndsOn: addDays(today, 29), freePlan: { name: 'Inicio' } })
  })

  it('with no end, is never suspended nor counted down', async () => {
    await save({ days: null })
    const id = await signUp('Eterna')
    await startFreePlan(t.db, id)
    setBillingEnforcement(true)
    expect(await suscripcion(id)).toMatchObject({ trialEndsOn: null, freePlan: { days: null } })
    expect(await companyIsActive(t.db)(id)).toBe(true)
  })

  it('waiting for its number is not suspended; once its days are gone, it is', async () => {
    const id = await signUp('Paciente')
    setBillingEnforcement(true)
    expect(await companyIsActive(t.db)(id)).toBe(true)
    await t.db.update(companyTrials).set({ endsOn: addDays(today, -1) }).where(eq(companyTrials.tenantId, id))
    expect(await companyIsActive(t.db)(id)).toBe(false)
    expect((await row(id)).freePlan).toBeNull()
  })

  it('gets none while it is off', async () => {
    await save({ enabled: false })
    const id = await signUp('Sin Regalo')
    await startFreePlan(t.db, id)
    expect(await suscripcion(id)).toMatchObject({ subscription: null, trialEndsOn: null, freePlan: null })
  })

  it('counts as on the free plan in Resumen', async () => {
    const { companies } = (await console_('GET', '/subscriptions/summary?period=month')).json<{ companies: { trial: number; noPlan: number } }>()
    // «Paciente» (its days are over) and «Sin Regalo».
    expect(companies.noPlan).toBe(2)
    expect(companies.trial).toBeGreaterThan(3)
  })
})

it('a company signed up with its number by our team starts counting when it goes live', async () => {
  const { id } = (await console_('POST', '/tenants', { ...company, name: 'Con Número' })).json<{ id: string }>()
  await t.db.insert(channelAccounts).values({ tenantId: id, wabaId: '9100', phoneNumberId: '9101', displayNumber: '+58 412-000-0000', label: 'Ventas' })
  expect((await console_('PUT', `/tenants/${id}/status`, { status: 'active' })).statusCode).toBe(204)
  const [trial] = await t.db.select().from(companyTrials).where(eq(companyTrials.tenantId, id))
  expect(trial?.endsOn).toBe(addDays(today, 6))
})
