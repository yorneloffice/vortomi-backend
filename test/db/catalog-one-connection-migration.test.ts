// Migration 0089: the connection an adapter read becomes a normal one, with the same key and reading
// the same data, and the connections companies made themselves stay as they were.
import { readFileSync, readdirSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CatalogMapping } from '../../src/db/schema/index.ts'
import { readMappedCatalog } from '../../src/modules/catalog-source/mapped-client.ts'

let client: PGlite

async function applyMigrations(from: string, stopAt: string | null): Promise<void> {
  const files = readdirSync('drizzle').filter((f) => f.endsWith('.sql')).sort()
  for (const file of files.filter((f) => f >= from && (stopAt === null || f < stopAt))) {
    for (const statement of readFileSync(`drizzle/${file}`, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) await client.exec(statement)
    }
  }
}

async function company(slug: string, source: { kind: string; url: string; key: string | null; mapping: object | null }): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into tenants (name, slug, status, plan, legal_name, tax_id, fiscal_address)
     values ($1, $1, 'active', 'team', $1, 'J-41234567-8', 'Caracas') returning id`,
    [slug],
  )
  await client.query('insert into catalog_sources (tenant_id, kind, base_url, encrypted_api_key, enabled, mapping) values ($1, $2, $3, $4, true, $5)', [rows[0]!.id, source.kind, source.url, source.key, source.mapping])
  return rows[0]!.id
}

const read = async (tenantId: string) =>
  (await client.query<{ kind: string; base_url: string; encrypted_api_key: string | null; enabled: boolean; mapping: CatalogMapping }>('select kind, base_url, encrypted_api_key, enabled, mapping from catalog_sources where tenant_id = $1', [tenantId])).rows[0]!

beforeAll(async () => {
  client = new PGlite()
  await applyMigrations('0000', '0089')
})
afterAll(async () => {
  await client.close()
})

describe('one kind of connection', () => {
  it('moves the adapter to a mapping that reads the same, and leaves the rest alone', async () => {
    const own = { name: 'title', price: 'price', currency: 'USD', stock: null, available: null, id: 'id', listPath: [], auth: 'none' }
    const adapted = await company('adaptada', { kind: 'lacampina_v1', url: 'https://tienda.test/api/v1', key: 'v1:cifrada', mapping: null })
    const connected = await company('propia', { kind: 'mapped_v1', url: 'https://otra.test/p', key: null, mapping: own })
    await applyMigrations('0089', null)

    const moved = await read(adapted)
    expect(moved).toMatchObject({ kind: 'mapped_v1', base_url: 'https://tienda.test/api/v1/productos', encrypted_api_key: 'v1:cifrada', enabled: true })
    const body = JSON.stringify({
      tasa_bcv: { valor: 888.1183, fecha: '2026-10-28T23:10:27.773Z' },
      productos: [{ id: 'p5', nombre: 'Botellón Nuevo', tipo: 'unidad', precio_usd: 8, precio_bs: 7104.95, disponible: true, existencia: 12 }],
    })
    const { catalog } = await readMappedCatalog(moved.base_url, 'clave', moved.mapping, () => Promise.resolve({ status: 200, headers: {}, body }))
    expect(catalog).toEqual({
      bsPerUsd: 888.1183, rateDate: '2026-10-28T23:10:27.773Z',
      products: [{ id: 'p5', name: 'Botellón Nuevo', detail: 'unidad', priceUsd: 8, priceVes: 7104.95, available: true, stock: 12 }],
    })

    expect(await read(connected)).toEqual({ kind: 'mapped_v1', base_url: 'https://otra.test/p', encrypted_api_key: null, enabled: true, mapping: { ...own, detail: null, otherPrice: null, rate: null, rateDate: null } })
  })
})
