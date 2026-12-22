import { eq, sql } from 'drizzle-orm'
import type { Database } from '../../db/client.ts'
import type { CatalogChangeOrigin, CatalogSourceKind } from '../../db/schema/enums.ts'
import { type CatalogMapping, catalogSources } from '../../db/schema/index.ts'
import type { CredentialCipher } from '../channels/credential-cipher.ts'
import type { SystemRate } from '../exchange-rates/exchange-rate-service.ts'
import type { CachedCatalog, CatalogCache } from './external-catalog.ts'
import type { CatalogRead } from './catalog-read.ts'
import { readLaCampinaCatalog } from './lacampina-client.ts'
import { readMappedCatalog } from './mapped-client.ts'
import { type PublicGet, publicGet } from './public-http.ts'

/** What the agent learns about a company's catalog source. */
export type CatalogLookup =
  /** The company sells from Vortomi's own inventory. */
  | { source: 'inventory' }
  /** The company's own system; catalog null when it cannot be read and nothing recent is kept. */
  | { source: 'external'; catalog: CachedCatalog | null }

/** A connection as it is stored, its key still encrypted. */
export type StoredConnection = typeof catalogSources.$inferSelect

export interface NewConnection {
  kind: CatalogSourceKind
  baseUrl: string
  /** Null: a public API. Left out: the key already stored stays. */
  apiKey?: string | null
  mapping: CatalogMapping | null
  /** Left out: as it was; a new connection starts turned off. */
  enabled?: boolean
  by: { userId: string | null; from: CatalogChangeOrigin }
}

/**
 * Companies whose catalog lives in their own system. Platform-side, like ChannelCredentials: the
 * table is not granted to company code, and the key is decrypted only for the call to that system,
 * never logged, returned by the API or kept in memory.
 */
export class CatalogSources {
  constructor(
    private readonly db: Database,
    private readonly cipher: CredentialCipher,
    private readonly cache: CatalogCache,
    private readonly fetchFn: typeof fetch = fetch,
    /** Reads the addresses companies type: public ones only. */
    private readonly get: PublicGet = publicGet,
  ) {}

  /** Binds the ciphertext to its company. */
  private static context(tenantId: string): string {
    return `catalog-source:${tenantId}`
  }

  async find(tenantId: string): Promise<StoredConnection | null> {
    const [row] = await this.db.select().from(catalogSources).where(eq(catalogSources.tenantId, tenantId))
    return row ?? null
  }

  async connect(tenantId: string, input: NewConnection): Promise<void> {
    const { kind, baseUrl, mapping, by } = input
    const key = input.apiKey === undefined ? {} : { encryptedApiKey: input.apiKey === null ? null : this.cipher.encrypt(input.apiKey, CatalogSources.context(tenantId)) }
    const values = { kind, baseUrl, mapping, updatedBy: by.userId, updatedFrom: by.from, ...key }
    await this.db
      .insert(catalogSources)
      .values({ tenantId, enabled: input.enabled ?? false, ...values })
      .onConflictDoUpdate({ target: catalogSources.tenantId, set: { ...values, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), updatedAt: sql`now()` } })
    this.cache.forget(tenantId)
  }

  async setEnabled(tenantId: string, enabled: boolean, by: NewConnection['by']): Promise<void> {
    await this.db.update(catalogSources).set({ enabled, updatedBy: by.userId, updatedFrom: by.from, updatedAt: sql`now()` }).where(eq(catalogSources.tenantId, tenantId))
    this.cache.forget(tenantId)
  }

  async remove(tenantId: string): Promise<void> {
    await this.db.delete(catalogSources).where(eq(catalogSources.tenantId, tenantId))
    this.cache.forget(tenantId)
  }

  /** The stored key, for the one call that needs it; null for a public API. */
  keyOf(source: StoredConnection): string | null {
    return source.encryptedApiKey === null ? null : this.cipher.decrypt(source.encryptedApiKey, CatalogSources.context(source.tenantId))
  }

  /** One read of the system itself, past the cache. */
  async read(source: StoredConnection): Promise<CatalogRead> {
    const apiKey = this.keyOf(source)
    if (source.kind === 'mapped_v1') return readMappedCatalog(source.baseUrl, apiKey, source.mapping!, this.get)
    return readLaCampinaCatalog(source.baseUrl, apiKey!, this.fetchFn)
  }

  async lookup(tenantId: string): Promise<CatalogLookup> {
    const source = await this.find(tenantId)
    if (!source?.enabled) return { source: 'inventory' }
    return { source: 'external', catalog: await this.cache.get(tenantId, () => this.read(source)) }
  }

  /**
   * The rate the company's own system prices with, as the agent uses it (2 decimals); null
   * without a system in use, or with one that has no rate of its own. Shares the catalog cache: it
   * costs no extra request to that system.
   */
  async systemRate(tenantId: string): Promise<SystemRate | null> {
    const source = await this.find(tenantId)
    if (!source?.enabled || source.kind === 'mapped_v1') return null
    const catalog = await this.cache.get(tenantId, () => this.read(source))
    return { bsPerUsd: catalog?.bsPerUsd?.toFixed(2) ?? null, rateDate: catalog?.rateDate ?? null }
  }
}
