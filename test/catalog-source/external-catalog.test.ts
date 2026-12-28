// A company's own system as its catalog: read only, kept in memory so a burst of messages costs it
// one request, served stale while it fails, and never with the key in anything we log or return.
// This one gives both prices and its own rate; most give less (mapped-catalog.test.ts).
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CatalogMapping, catalogSources } from '../../src/db/schema/index.ts'
import { externalCatalog } from '../../src/modules/agent/agent-catalog.ts'
import { CredentialCipher } from '../../src/modules/channels/credential-cipher.ts'
import { CatalogSources } from '../../src/modules/catalog-source/catalog-sources.ts'
import { CatalogCache } from '../../src/modules/catalog-source/external-catalog.ts'
import { CatalogSourceError } from '../../src/modules/catalog-source/catalog-read.ts'
import { readMappedCatalog } from '../../src/modules/catalog-source/mapped-client.ts'
import type { PublicGet, PublicResponse } from '../../src/modules/catalog-source/public-http.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'
import { testCatalogRules } from '../helpers/platform.ts'

const KEY = 'test_key_that_must_never_leak_0123456789abcd'
const ADDRESS = 'https://example.test/api/v1/productos'
const FIXTURE = {
  tasa_bcv: { valor: 888.1183, fecha: '2026-10-28T23:10:27.773Z' },
  productos: [
    { id: 'p1', nombre: 'Recarga 19L', tipo: 'recarga', precio_usd: 0.9, precio_bs: 799.31, disponible: true, existencia: null },
    { id: 'p4', nombre: 'Recarga 5L', tipo: 'recarga', precio_usd: 0.6, precio_bs: 532.87, disponible: true, existencia: null },
    { id: 'p5', nombre: 'Botellón Nuevo', tipo: 'unidad', precio_usd: 8.0, precio_bs: 7104.95, disponible: true, existencia: 12 },
    { id: 'p6', nombre: 'Bolsa de Hielo', tipo: 'unidad', precio_usd: 2.0, precio_bs: 1776.24, disponible: false, existencia: 0 },
  ],
}
const MAPPING: CatalogMapping = {
  name: 'nombre', price: 'precio_usd', currency: 'USD', stock: 'existencia', available: 'disponible', detail: 'tipo', otherPrice: 'precio_bs',
  rate: 'tasa_bcv.valor', rateDate: 'tasa_bcv.fecha', id: 'id', listPath: ['productos'], auth: 'bearer',
}

const ok = (body: unknown, headers: Record<string, string> = {}): PublicResponse => ({ status: 200, headers, body: JSON.stringify(body) })
const status = (code: number): PublicResponse => ({ status: code, headers: {}, body: '' })

/** Plays the company's system: answers with the fixture (or what a test sets) and counts the requests. */
function fakeApi(responses: PublicResponse[] = []) {
  const calls: { url: string; auth: string | undefined }[] = []
  const get: PublicGet = (url, headers) => {
    calls.push({ url, auth: headers['authorization'] })
    return Promise.resolve(responses.shift() ?? ok(FIXTURE, { 'x-ratelimit-remaining': '58' }))
  }
  return { get, calls }
}
const readFrom = (api: { get: PublicGet }) => () => readMappedCatalog(ADDRESS, KEY, MAPPING, api.get)

describe('reading a system with its own rate', () => {
  it('reads both prices, the rate and its day, with the key in the header', async () => {
    const api = fakeApi()
    const { catalog, remaining } = await readFrom(api)()
    expect(api.calls).toEqual([{ url: ADDRESS, auth: `Bearer ${KEY}` }])
    expect(remaining).toBe(58)
    expect(catalog).toMatchObject({ bsPerUsd: 888.1183, rateDate: '2026-10-28T23:10:27.773Z' })
    expect(catalog.products[0]).toEqual({ id: 'p1', name: 'Recarga 19L', detail: 'recarga', priceUsd: 0.9, priceVes: 799.31, available: true, stock: null })
    expect(catalog.products[2]).toMatchObject({ detail: 'unidad', stock: 12 })
  })

  it('retries a 503, refuses a malformed answer or one without its rate, and never puts the key in an error', async () => {
    expect((await readFrom(fakeApi([status(503)]))()).catalog.products).toHaveLength(4)
    const errors = await Promise.all([ok({ productos: 'nope' }), ok({ productos: FIXTURE.productos }), ok({ ...FIXTURE, tasa_bcv: { valor: 0 } }), status(401)].map((answer) => readFrom(fakeApi([answer]))().catch((e: unknown) => e)))
    for (const error of errors) {
      expect(error).toBeInstanceOf(CatalogSourceError)
      expect(JSON.stringify({ message: (error as Error).message, ...(error as object) })).not.toContain(KEY)
    }
  })
})

describe('the catalog in memory', () => {
  it('ten customers at once cost one request; a fresh catalog is not asked again', async () => {
    let now = 0
    const cache = new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10, now: () => now })
    const api = fakeApi()
    const all = await Promise.all(Array.from({ length: 10 }, () => cache.get('t', readFrom(api))))
    expect(api.calls).toHaveLength(1)
    expect(all.every((c) => c?.products.length === 4 && !c.stale)).toBe(true)
    now = 60_000
    await cache.get('t', readFrom(api))
    expect(api.calls).toHaveLength(1)
  })

  it('while the system fails, the last catalog is served stale for ten minutes, then nothing', async () => {
    let now = 0
    const cache = new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10, now: () => now })
    const api = fakeApi([ok(FIXTURE), status(500), status(500)])
    await cache.get('t', readFrom(api))
    now = 120_000
    expect(await cache.get('t', readFrom(api))).toMatchObject({ stale: true })
    now = 700_000
    expect(await cache.get('t', readFrom(api))).toBeNull()
  })

  it('tells each failed read, with the reason and never the key', async () => {
    const failures: { key: string; message: string }[] = []
    const cache = new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10, onError: (key, e) => failures.push({ key, message: (e as Error).message }) })
    const refused = { get: () => Promise.reject(new CatalogSourceError('Catalog source unreachable (Error ECONNREFUSED)', null)) }
    expect(await cache.get('t', readFrom(refused))).toBeNull()
    await cache.get('u', readFrom(fakeApi([status(403)])))
    expect(failures).toEqual([
      { key: 't', message: 'Catalog source unreachable (Error ECONNREFUSED)' },
      { key: 'u', message: 'Catalog source answered 403' },
    ])
    expect(JSON.stringify(failures)).not.toContain(KEY)
  })

  it('stops asking when its per-minute budget runs low or it asks us to wait', async () => {
    let now = 0
    const cache = new CatalogCache({ ttlMs: 1_000, staleMaxMs: 600_000, minRemaining: 10, now: () => now })
    const api = fakeApi([ok(FIXTURE, { 'x-ratelimit-remaining': '5' })])
    await cache.get('t', readFrom(api))
    now = 30_000
    expect(await cache.get('t', readFrom(api))).toMatchObject({ stale: true })
    expect(api.calls).toHaveLength(1)
  })
})

describe('what the agent sees', () => {
  it('a small catalog goes whole into the prompt; a number finds its size and nothing else', async () => {
    const catalog = (await new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10 }).get('t', readFrom(fakeApi())))!
    const view = externalCatalog(testCatalogRules, catalog)
    expect(view.bsPerUsd).toBe('888.12')
    expect((await view.forPrompt('hola')).products).toHaveLength(4)
    const found = await view.search('recarga de 19 litros')
    expect(JSON.stringify(found)).toContain('Recarga 19L')
    expect((await view.search('19')).products).toEqual([{ name: 'Recarga 19L', detail: 'recarga', priceUsd: '0.90', priceBs: '799.31', availability: 'available' }])
    expect(JSON.stringify(await view.search('hielo'))).toContain('out of stock')
  })

  it('without «Usar la tasa de mi sistema», every Bs price comes from the dollar one at the company rate', async () => {
    const catalog = (await new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10 }).get('t', readFrom(fakeApi())))!
    const own = externalCatalog(testCatalogRules, catalog, { from: 'company', bsPerUsd: '900.00' })
    expect(own.bsPerUsd).toBe('900.00')
    expect((await own.search('19')).products).toEqual([{ name: 'Recarga 19L', detail: 'recarga', priceUsd: '0.90', priceBs: '810.00', availability: 'available' }])
    const noRate = externalCatalog(testCatalogRules, catalog, { from: 'company', bsPerUsd: null })
    expect(noRate.bsPerUsd).toBeNull()
    expect((await noRate.search('19')).products).toEqual([expect.objectContaining({ priceUsd: '0.90', priceBs: undefined })])
  })

  it('an unreadable catalog tells the agent not to give prices', async () => {
    // Nothing is pushed before asking (a greeting stays a greeting); the search tool says it plainly.
    expect(await externalCatalog(testCatalogRules, null).forPrompt('hola')).toEqual({ products: [], unavailable: true })
    expect((await externalCatalog(testCatalogRules, null).search('precio')).note).toContain('Do not give prices')
  })
})

describe('connecting a company', () => {
  let t: TestDatabase
  let a: SeededTenant
  let b: SeededTenant
  beforeAll(async () => {
    t = await createTestDatabase()
    ;({ a, b } = await seedTwoTenants(t.db))
  })
  afterAll(async () => {
    await t.close()
  })

  it('stores the key encrypted, reads with it, and only for that company', async () => {
    const api = fakeApi()
    const sources = new CatalogSources(t.db, new CredentialCipher(Buffer.alloc(32, 7).toString('base64')), new CatalogCache({ ttlMs: 90_000, staleMaxMs: 600_000, minRemaining: 10 }), api.get)
    await sources.connect(a.tenantId, { baseUrl: ADDRESS, apiKey: KEY, mapping: MAPPING, enabled: true, by: { userId: null, from: 'console' } })
    const [row] = await t.db.select().from(catalogSources).where(eq(catalogSources.tenantId, a.tenantId))
    expect(row!.encryptedApiKey).not.toContain(KEY)
    expect(await sources.lookup(a.tenantId)).toMatchObject({ source: 'external', catalog: { bsPerUsd: 888.1183 } })
    expect(api.calls[0]!.auth).toBe(`Bearer ${KEY}`)
    expect(await sources.lookup(b.tenantId)).toEqual({ source: 'inventory' })
  })
})
