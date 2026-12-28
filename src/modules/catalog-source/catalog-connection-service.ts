import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import type { CatalogChangeOrigin } from '../../db/schema/enums.ts'
import { tenants, users } from '../../db/schema/index.ts'
import { type DetectedField, type FieldSuggestion, detectList, hasMorePages, rateDateBeside } from './catalog-detect.ts'
import { type FieldChoice, fieldChoiceInput, toMappedCatalog } from './catalog-mapping.ts'
import { type CatalogFailure, CatalogSourceError } from './catalog-read.ts'
import type { CatalogSources, StoredConnection } from './catalog-sources.ts'
import { readUnknownCatalog } from './mapped-client.ts'
import { type PublicGet, parsePublicUrl, publicGet } from './public-http.ts'

/** Reads of a company's system asked from the panel: enough to set it up, not to use us against it. */
const MAX_READS = 20
const READS_WINDOW_MS = 5 * 60_000

/** A pasted key may come as «Bearer abc»; a header takes one line of plain characters. */
const apiKey = z
  .string()
  .max(2_000)
  .transform((text) => text.trim().replace(/^bearer\s+/i, ''))
  .pipe(z.string().regex(/^[\x21-\x7e]+$/))

/** Left out: the key already stored serves. Null: the API is public. */
const address = { url: z.string().trim().min(1).max(2_000), apiKey: apiKey.nullable().optional() }
export const testConnectionInput = z.object(address)
export const saveConnectionInput = z.object({ ...address, fields: fieldChoiceInput })
export const enableConnectionInput = z.object({ enabled: z.boolean() })

export interface ConnectionTest {
  /** Products in the list. */
  count: number
  fields: DetectedField[]
  /** Amounts outside the products: where the system's rate would be. */
  general: DetectedField[]
  suggestion: FieldSuggestion
}

export interface ConnectionView {
  connection: {
    enabled: boolean
    url: string
    hasKey: boolean
    fields: FieldChoice
    updatedAt: Date
    /** Who changed it last; the company sees our people only as Vortomi's team. */
    updatedBy: { name: string | null; from: CatalogChangeOrigin }
  } | null
}

export type ConnectionRule =
  | CatalogFailure
  | 'catalog_not_connected'
  | 'catalog_key_needed'
  | 'catalog_too_many_tests'
  | 'tenant_not_found'

/** A connection that cannot be tested, saved or used as asked, and why (the panel says it in Spanish). */
export class CatalogConnectionError extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    readonly code: ConnectionRule,
  ) {
    super(code)
    this.name = 'CatalogConnectionError'
  }
}

export interface Actor {
  userId: string
  from: CatalogChangeOrigin
}

/**
 * «Ajustes → Inventario»: a company connects its own API by itself, or we do it from the console;
 * it is the same connection. Nothing is saved or turned on without having been read just before.
 * The caller proves who may: this runs on the server's role and calls outside, never inside a
 * company's transaction.
 */
export class CatalogConnectionService {
  private readonly reads = new Map<string, number[]>()

  constructor(
    private readonly db: Database,
    private readonly sources: CatalogSources,
    private readonly get: PublicGet = publicGet,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the agent sells from the company's API: what Inventario warns about. */
  async usesApi(tenantId: string): Promise<boolean> {
    return (await this.sources.find(tenantId))?.enabled ?? false
  }

  async view(tenantId: string, viewer: CatalogChangeOrigin): Promise<ConnectionView> {
    if (viewer === 'console') await this.requireTenant(tenantId)
    const source = await this.sources.find(tenantId)
    if (!source) return { connection: null }
    const [author] = source.updatedBy ? await this.db.select({ name: users.name }).from(users).where(eq(users.id, source.updatedBy)) : []
    const { mapping } = source
    return {
      connection: {
        enabled: source.enabled,
        url: source.baseUrl,
        hasKey: source.encryptedApiKey !== null,
        fields: {
          name: mapping.name, price: mapping.price, currency: mapping.currency, stock: mapping.stock, available: mapping.available,
          detail: mapping.detail, otherPrice: mapping.otherPrice, rate: mapping.rate,
        },
        updatedAt: source.updatedAt,
        updatedBy: { name: viewer === 'company' && source.updatedFrom === 'console' ? null : (author?.name ?? null), from: source.updatedFrom },
      },
    }
  }

  /** «Probar conexión»: reads an address and says what it holds. Saves nothing. */
  async test(tenantId: string, input: z.infer<typeof testConnectionInput>): Promise<ConnectionTest> {
    const { list } = await this.explore(tenantId, input)
    return { count: list.count, fields: list.fields, general: list.general, suggestion: list.suggestion }
  }

  /** Reads it once more with the fields chosen, and only then keeps it. */
  async save(tenantId: string, input: z.infer<typeof saveConnectionInput>, actor: Actor): Promise<{ products: number; skipped: number }> {
    const { url, key, raw, list } = await this.explore(tenantId, input)
    const { fields } = input
    const known = new Set(list.fields.map((f) => f.path))
    const chosen = [fields.name, fields.price, fields.stock, fields.available, fields.detail, fields.otherPrice].filter((path) => path !== null)
    if (chosen.some((path) => !known.has(path)) || (fields.rate !== null && !list.general.some((f) => f.path === fields.rate))) throw new CatalogConnectionError(422, 'catalog_fields_missing')
    const mapping = { ...fields, rateDate: fields.rate && rateDateBeside(raw.payload, fields.rate), listPath: list.listPath, id: list.id, auth: raw.auth }
    const { catalog, skipped } = toMappedCatalog(raw.payload, mapping)
    await this.sources.connect(tenantId, { baseUrl: url, apiKey: key, mapping, by: actor })
    return { products: catalog.products.length, skipped }
  }

  /** Reads the connection as it is saved, for «Probar conexión» on it. */
  async check(tenantId: string): Promise<{ products: number }> {
    const source = await this.connected(tenantId)
    this.countRead(tenantId)
    const { catalog } = await this.sources.read(source)
    if (catalog.partial) throw new CatalogConnectionError(422, 'catalog_paged')
    return { products: catalog.products.length }
  }

  /** On only if it can be read right now: the agent is never left without products. */
  async setEnabled(tenantId: string, enabled: boolean, actor: Actor): Promise<void> {
    if (enabled) await this.check(tenantId)
    else await this.connected(tenantId)
    await this.sources.setEnabled(tenantId, enabled, actor)
  }

  async remove(tenantId: string): Promise<void> {
    await this.connected(tenantId)
    await this.sources.remove(tenantId)
  }

  private async explore(tenantId: string, input: z.infer<typeof testConnectionInput>) {
    await this.requireTenant(tenantId)
    const url = parsePublicUrl(input.url).href
    const stored = await this.sources.find(tenantId)
    const key = input.apiKey === undefined ? this.storedKeyFor(url, stored) : input.apiKey
    this.countRead(tenantId)
    const raw = await readUnknownCatalog(url, key, this.get)
    const list = detectList(raw.payload)
    if (!list) throw new CatalogSourceError('Catalog source has no list of products', 200, null, 'catalog_no_products')
    if (hasMorePages(raw.payload, raw.headers, list.count)) throw new CatalogSourceError('Catalog source answers in pages', 200, null, 'catalog_paged')
    return { url, key, raw, list }
  }

  /** The stored key goes only to where it was typed for: another address could be anyone's. */
  private storedKeyFor(url: string, stored: StoredConnection | null): string | null {
    if (!stored?.encryptedApiKey) return null
    if (new URL(stored.baseUrl).origin !== new URL(url).origin) throw new CatalogConnectionError(422, 'catalog_key_needed')
    return this.sources.keyOf(stored)
  }

  private async connected(tenantId: string): Promise<StoredConnection> {
    const source = await this.sources.find(tenantId)
    if (!source) throw new CatalogConnectionError(404, 'catalog_not_connected')
    return source
  }

  private async requireTenant(tenantId: string): Promise<void> {
    const [tenant] = await this.db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId))
    if (!tenant) throw new CatalogConnectionError(404, 'tenant_not_found')
  }

  private countRead(tenantId: string): void {
    const now = this.now()
    const recent = (this.reads.get(tenantId) ?? []).filter((at) => now - at < READS_WINDOW_MS)
    if (recent.length >= MAX_READS) throw new CatalogConnectionError(409, 'catalog_too_many_tests')
    this.reads.set(tenantId, [...recent, now])
  }
}
