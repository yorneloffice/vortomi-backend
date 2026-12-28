// Migration 0088: what each company had written for its agent becomes its first information sheet,
// word for word, and the old text stays (the previous version of the server still reads it).
import { readFileSync, readdirSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let client: PGlite

async function applyMigrations(from: string, stopAt: string | null): Promise<void> {
  const files = readdirSync('drizzle').filter((f) => f.endsWith('.sql')).sort()
  for (const file of files.filter((f) => f >= from && (stopAt === null || f < stopAt))) {
    for (const statement of readFileSync(`drizzle/${file}`, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) await client.exec(statement)
    }
  }
}

async function company(name: string, businessInfo: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into tenants (name, slug, status, plan, legal_name, tax_id, fiscal_address)
     values ($1, $2, 'active', 'team', $1, 'J-41234567-8', 'Caracas') returning id`,
    [name, name.toLowerCase()],
  )
  await client.query('insert into agent_settings (tenant_id, business_info) values ($1, $2)', [rows[0]!.id, businessInfo])
  return rows[0]!.id
}

beforeAll(async () => {
  client = new PGlite()
  await applyMigrations('0000', '0088')
})
afterAll(async () => {
  await client.close()
})

describe('the text of each company becomes a sheet', () => {
  it('keeps every word, up to the longest text there could be, and skips the empty ones', async () => {
    const long = `Pan de jamón.\n\n${'ñ'.repeat(3985)}`
    expect(long).toHaveLength(4000)
    const bakery = await company('Panaderia', long)
    await company('Vacia', '   ')
    await applyMigrations('0088', null)

    const { rows } = await client.query<{ tenant_id: string; body: string; active: boolean; area: string }>('select tenant_id, body, active, area from agent_documents')
    expect(rows).toEqual([{ tenant_id: bakery, body: long, active: true, area: 'information' }])
    const kept = await client.query<{ business_info: string }>('select business_info from agent_settings where tenant_id = $1', [bakery])
    expect(kept.rows[0]!.business_info).toBe(long)
  })
})
