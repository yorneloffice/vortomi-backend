// Ajustes → Inventario: a company connects its own API by itself (or we do, from the console), the
// key is optional and never comes back, nothing is used without having been read, and the switch
// decides where the agent reads the products from.
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { catalogSources, platformActivity } from '../../src/db/schema/index.ts'
import { CredentialCipher } from '../../src/modules/channels/credential-cipher.ts'
import { CatalogConnectionService, type ConnectionTest, type ConnectionView } from '../../src/modules/catalog-source/catalog-connection-service.ts'
import { CatalogSources } from '../../src/modules/catalog-source/catalog-sources.ts'
import { CatalogCache } from '../../src/modules/catalog-source/external-catalog.ts'
import type { PublicResponse } from '../../src/modules/catalog-source/public-http.ts'
import { buildTestApp } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

const URL_ = 'https://api.tienda.test/productos'
const KEY = 'clave-que-nunca-debe-volver'
const PRODUCTS = [
  { id: 1, nombre: 'Café 500 g', precio: 6.5, stock: 18 },
  { id: 2, nombre: 'Azúcar 1 kg', precio: 1.8, stock: 40 },
  { id: 3, nombre: 'Sin precio', precio: 0, stock: 1 },
]
const FIELDS = { name: 'nombre', price: 'precio', currency: 'USD', stock: 'stock', available: null, detail: null, otherPrice: null, rate: null }

let t: TestDatabase
let app: FastifyInstance
let a: SeededTenant
let b: SeededTenant
let sources: CatalogSources
const who = { laura: '', pedro: '', yornel: '', ana: '' }

/** The company's system: what it answers, and every request it got. */
const api = {
  calls: [] as { url: string; headers: Record<string, string> }[],
  answer: (_headers: Record<string, string>): PublicResponse => ok(PRODUCTS),
}
const ok = (body: unknown, headers: Record<string, string> = {}): PublicResponse => ({ status: 200, headers, body: JSON.stringify(body) })
const status = (code: number): PublicResponse => ({ status: code, headers: {}, body: '' })

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a, b } = await seedTwoTenants(t.db))
  who.laura = await seedUser(t.db, 'Laura')
  who.pedro = await seedUser(t.db, 'Pedro')
  who.ana = await seedUser(t.db, 'Ana')
  who.yornel = await seedUser(t.db, 'Yornel', 'super_admin')
  await seedMembership(t.db, a.tenantId, who.laura, { role: 'admin' })
  await seedMembership(t.db, a.tenantId, who.pedro)
  await seedMembership(t.db, b.tenantId, who.ana, { role: 'admin' })
  const get = (url: string, headers: Record<string, string>) => {
    api.calls.push({ url, headers })
    return Promise.resolve(api.answer(headers))
  }
  sources = new CatalogSources(t.db, new CredentialCipher(Buffer.alloc(32, 7).toString('base64')), new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10 }), get)
  let clock = 0
  // Each read is a minute after the last, so only the test about the limit reaches it.
  app = await buildTestApp(t.db, { catalogs: sources, catalogConnections: new CatalogConnectionService(t.db, sources, get, () => (clock += 60_000)) })
})

beforeEach(async () => {
  await t.db.delete(catalogSources)
  api.calls = []
  api.answer = () => ok(PRODUCTS)
})

afterAll(async () => {
  await app.close()
  await t.close()
})

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
const call = async (method: Method, path = '', payload?: object, userId = who.laura, tenantId = a.tenantId) =>
  app.inject({ method, url: `/api/tenants/${tenantId}/catalog-source${path}`, headers: await bearer(userId), ...(payload ? { payload } : {}) })
const fromConsole = async (method: Method, path = '', payload?: object, userId = who.yornel) =>
  app.inject({ method, url: `/api/platform/tenants/${a.tenantId}/catalog-source${path}`, headers: await bearer(userId, { aal: 'aal2' }), ...(payload ? { payload } : {}) })
const stored = async () => (await t.db.select().from(catalogSources).where(eq(catalogSources.tenantId, a.tenantId)))[0]

describe('who may configure it', () => {
  it('only the company’s admins and our console; an outsider never makes us call anyone', async () => {
    for (const [method, path, body] of [['GET', '', undefined], ['POST', '/test', { url: URL_ }], ['PUT', '', { url: URL_, fields: FIELDS }], ['PUT', '/enabled', { enabled: true }], ['DELETE', '', undefined]] as const) {
      expect((await call(method, path, body, who.pedro)).json()).toEqual({ error: 'admin_required' })
      expect((await call(method, path, body, who.ana)).json()).toEqual({ error: 'not_a_member' })
      expect((await fromConsole(method, path, body, who.laura)).json()).toEqual({ error: 'platform_admin_required' })
    }
    expect(api.calls).toEqual([])
  })

  it('everyone in the company may know whether it is in use, and nothing else', async () => {
    expect((await call('GET', '/status', undefined, who.pedro)).json()).toEqual({ usesApi: false })
    expect((await call('GET', '/status', undefined, who.ana)).statusCode).toBe(403)
  })
})

describe('connecting a public API', () => {
  it('tests it without a key, saves it turned off, and the switch decides what the agent reads', async () => {
    const test = (await call('POST', '/test', { url: URL_ })).json<ConnectionTest>()
    expect(test).toMatchObject({ count: 3, suggestion: { name: 'nombre', price: 'precio', currency: null, stock: 'stock' } })
    expect(await stored()).toBeUndefined()

    const saved = (await call('PUT', '', { url: URL_, apiKey: null, fields: FIELDS })).json<ConnectionView & { saved: object }>()
    expect(saved).toMatchObject({
      saved: { products: 2, skipped: 1 },
      connection: { enabled: false, url: URL_, hasKey: false, fields: FIELDS, updatedBy: { name: 'Laura', from: 'company' } },
    })
    expect(api.calls.every((c) => !('authorization' in c.headers) && !('x-api-key' in c.headers))).toBe(true)
    expect(await sources.lookup(a.tenantId)).toEqual({ source: 'inventory' })

    expect((await call('PUT', '/enabled', { enabled: true })).json<ConnectionView>().connection?.enabled).toBe(true)
    expect(await sources.lookup(a.tenantId)).toMatchObject({ source: 'external', catalog: { bsPerUsd: null, products: [{ name: 'Café 500 g', priceUsd: 6.5, stock: 18 }, {}] } })
    expect((await call('GET', '/status', undefined, who.pedro)).json()).toEqual({ usesApi: true })
    expect(await sources.lookup(b.tenantId)).toEqual({ source: 'inventory' })
    // It has no rate of its own: the exchange-rate card offers nothing to switch.
    expect(await sources.systemRate(a.tenantId)).toBeNull()

    expect((await call('PUT', '/enabled', { enabled: false })).json<ConnectionView>().connection).toMatchObject({ enabled: false, url: URL_ })
    expect(await sources.lookup(a.tenantId)).toEqual({ source: 'inventory' })
  })

  it('does not turn on what cannot be read now, and turning it off never needs the system', async () => {
    await call('PUT', '', { url: URL_, fields: FIELDS })
    api.answer = () => status(500)
    expect((await call('PUT', '/enabled', { enabled: true })).json()).toEqual({ error: 'catalog_http_error' })
    expect((await stored())!.enabled).toBe(false)
    expect((await call('PUT', '/enabled', { enabled: false })).statusCode).toBe(200)
  })
})

describe('the key', () => {
  it('is sent the way the system accepts, kept encrypted, and never comes back', async () => {
    api.answer = (headers) => (headers['x-api-key'] === KEY ? ok(PRODUCTS) : status(401))
    const saved = await call('PUT', '', { url: URL_, apiKey: `Bearer ${KEY}`, fields: FIELDS })
    expect(saved.json<ConnectionView>().connection).toMatchObject({ hasKey: true })
    expect((await stored())!.mapping).toMatchObject({ auth: 'x_api_key' })
    const row = JSON.stringify(await stored())
    for (const text of [saved.body, (await call('GET')).body, (await fromConsole('GET')).body, row]) expect(text).not.toContain(KEY)
    expect((await call('PUT', '/enabled', { enabled: true })).statusCode).toBe(200)
    expect(api.calls.at(-1)!.headers).toEqual({ 'x-api-key': KEY })
  })

  it('left out, the stored one serves for the same system and never travels to another', async () => {
    await call('PUT', '', { url: URL_, apiKey: KEY, fields: FIELDS })
    api.calls = []
    expect((await call('PUT', '', { url: `${URL_}?activos=1`, fields: FIELDS })).statusCode).toBe(200)
    expect(api.calls[0]!.headers).toEqual({ authorization: `Bearer ${KEY}` })
    api.calls = []
    for (const [method, path] of [['POST', '/test'], ['PUT', '']] as const)
      expect((await call(method, path, { url: 'https://otra.test/p', fields: FIELDS })).json()).toEqual({ error: 'catalog_key_needed' })
    expect(api.calls).toEqual([])
    // Null takes it out: the API became public.
    await call('PUT', '', { url: URL_, apiKey: null, fields: FIELDS })
    expect((await stored())!.encryptedApiKey).toBeNull()
  })
})

describe('what it says when it cannot', () => {
  it('names the reason of each refusal and saves nothing', async () => {
    const cases: [PublicResponse, string][] = [
      [status(403), 'catalog_denied'], [status(302), 'catalog_redirected'], [status(404), 'catalog_http_error'],
      [{ status: 200, headers: {}, body: '<html>' }, 'catalog_not_json'], [ok({ hola: 1 }), 'catalog_no_products'], [ok({ data: PRODUCTS, next: 'https://api.tienda.test/2' }), 'catalog_paged'],
    ]
    for (const [answer, error] of cases) {
      api.answer = () => answer
      const response = await call('PUT', '', { url: URL_, fields: FIELDS })
      expect([response.statusCode, response.json()]).toEqual([422, { error }])
    }
    api.answer = () => ok(PRODUCTS)
    expect((await call('PUT', '', { url: URL_, fields: { ...FIELDS, price: 'monto' } })).json()).toEqual({ error: 'catalog_fields_missing' })
    expect((await call('POST', '/test', { url: 'https://10.0.0.1/p' })).json()).toEqual({ error: 'catalog_url_private' })
    expect((await call('POST', '/test', { url: URL_, apiKey: 'dos\nlineas' })).statusCode).toBe(400)
    expect(await stored()).toBeUndefined()
    for (const [method, path, body] of [['PUT', '/enabled', { enabled: true }], ['POST', '/check', {}], ['DELETE', '', undefined]] as const)
      expect((await call(method, path, body)).json()).toEqual({ error: 'catalog_not_connected' })
  })

  it('stops a company that asks too many times in a few minutes', async () => {
    const service = new CatalogConnectionService(t.db, sources, () => Promise.resolve(ok(PRODUCTS)), () => 0)
    for (let i = 0; i < 20; i++) await service.test(a.tenantId, { url: URL_ })
    await expect(service.test(a.tenantId, { url: URL_ })).rejects.toMatchObject({ code: 'catalog_too_many_tests' })
    expect((await service.test(b.tenantId, { url: URL_ })).count).toBe(3)
  })
})

describe('from the console', () => {
  it('is the same connection; the company sees our people as the team, and what we did is recorded', async () => {
    await fromConsole('POST', '/test', { url: URL_ })
    expect((await fromConsole('PUT', '', { url: URL_, apiKey: KEY, fields: FIELDS })).json<ConnectionView>().connection?.updatedBy).toEqual({ name: 'Yornel', from: 'console' })
    expect((await call('GET')).json<ConnectionView>().connection).toMatchObject({ hasKey: true, updatedBy: { name: null, from: 'console' } })
    await fromConsole('PUT', '/enabled', { enabled: true })
    await fromConsole('PUT', '/enabled', { enabled: false })
    expect((await fromConsole('DELETE')).json()).toEqual({ connection: null })
    const rows = await t.db.select({ action: platformActivity.action }).from(platformActivity).where(eq(platformActivity.tenantId, a.tenantId)).orderBy(platformActivity.createdAt)
    expect(rows.map((r) => r.action)).toEqual(['catalog.connected', 'catalog.enabled', 'catalog.disabled', 'catalog.removed'])
  })
})

describe('a system with its own rate', () => {
  const payload = { tasa: { valor: 250, fecha: '2026-12-28' }, productos: PRODUCTS.map((p) => ({ ...p, precio_bs: p.precio * 250, tipo: `tipo ${p.id}` })) }
  const fields = { ...FIELDS, detail: 'tipo', otherPrice: 'precio_bs', rate: 'tasa.valor' }

  it('any company may connect one: the rate is read with the products and the panel shows it', async () => {
    api.answer = () => ok(payload)
    expect((await call('POST', '/test', { url: URL_ })).json<ConnectionTest>()).toMatchObject({ general: [{ path: 'tasa.valor', samples: [{ amount: 250 }] }], suggestion: { rate: 'tasa.valor', detail: 'tipo' } })
    expect((await call('PUT', '', { url: URL_, fields })).json<ConnectionView>().connection?.fields).toEqual(fields)
    await call('PUT', '/enabled', { enabled: true })
    expect(await sources.lookup(a.tenantId)).toMatchObject({ catalog: { bsPerUsd: 250, rateDate: '2026-12-28', products: [{ priceUsd: 6.5, priceVes: 1625, detail: 'tipo 1' }, {}] } })
    expect(await sources.systemRate(a.tenantId)).toEqual({ bsPerUsd: '250.00', rateDate: '2026-12-28' })
  })

  it('refuses a rate that is not there, and a second price without the rate or equal to the first', async () => {
    api.answer = () => ok(payload)
    expect((await call('PUT', '', { url: URL_, fields: { ...fields, rate: 'dolar' } })).json()).toEqual({ error: 'catalog_fields_missing' })
    for (const wrong of [{ rate: null }, { otherPrice: 'precio' }]) expect((await call('PUT', '', { url: URL_, fields: { ...fields, ...wrong } })).statusCode).toBe(400)
    expect(await stored()).toBeUndefined()
  })
})
