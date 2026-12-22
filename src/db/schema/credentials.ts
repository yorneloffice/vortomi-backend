import { sql } from 'drizzle-orm'
import { boolean, check, foreignKey, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { users } from './access.ts'
import { oneOf, tenantIdColumn, timestamptz } from './columns.ts'
import { CATALOG_CHANGE_ORIGINS, CATALOG_SOURCE_KINDS, type CatalogCurrency } from './enums.ts'
import { channelAccounts, tenants } from './tenancy.ts'

/**
 * Access token each number sends with, encrypted (modules/channels/credential-cipher.ts).
 * Platform-only: RLS on and NO grant to tenant_scoped, so company code cannot even
 * see that the row exists (drizzle/0007_outbound_security.sql).
 */
export const channelCredentials = pgTable(
  'channel_credentials',
  {
    channelAccountId: uuid('channel_account_id').primaryKey(),
    tenantId: tenantIdColumn(),
    encryptedAccessToken: text('encrypted_access_token').notNull(),
    // The number's two-step verification PIN, encrypted the same way: set when Vortomi registered a
    // new number on Cloud API (not one coming from the WhatsApp Business app, already registered).
    encryptedTwoStepPin: text('encrypted_two_step_pin'),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'channel_credentials_channel_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }).onDelete('cascade'),
  ],
)

/** How the key to a company's API travels: whichever way it accepted when it was tested. */
export type CatalogAuth = 'none' | 'bearer' | 'x_api_key'

/** How to read a company's own API: its fields are paths of keys joined with dots («precio.venta»). */
export interface CatalogMapping {
  name: string
  price: string
  currency: CatalogCurrency
  stock: string | null
  /** A yes/no field; false: the product is not offered. */
  available: string | null
  /** The product's own code; null: its name serves. */
  id: string | null
  /** Keys down to the list of products; empty when the answer is the list itself. */
  listPath: string[]
  auth: CatalogAuth
}

/**
 * A company whose catalog lives in its own system (prices and availability read live), with the
 * key to that system encrypted like the numbers' tokens (null: a public API). Set by the company
 * in Ajustes → Inventario or by us in the console. Turned off, the agent sells from Vortomi's
 * inventory and the connection stays. Platform-only, like channel_credentials: RLS on and no grant
 * to tenant_scoped (drizzle security migration of this table).
 */
export const catalogSources = pgTable(
  'catalog_sources',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id),
    kind: text('kind', { enum: CATALOG_SOURCE_KINDS }).notNull(),
    // 'mapped_v1': the full address of the product list; an adapter: the root of its API.
    baseUrl: text('base_url').notNull(),
    encryptedApiKey: text('encrypted_api_key'),
    enabled: boolean('enabled').notNull().default(true),
    // Which fields of the company's API are the name, the price...; null for an adapter.
    mapping: jsonb('mapping').$type<CatalogMapping>(),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedFrom: text('updated_from', { enum: CATALOG_CHANGE_ORIGINS }).notNull().default('console'),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('catalog_sources_kind_check', oneOf(t.kind, CATALOG_SOURCE_KINDS)),
    check('catalog_sources_base_url_check', sql`${t.baseUrl} ~ '^https://'`),
    check('catalog_sources_updated_from_check', oneOf(t.updatedFrom, CATALOG_CHANGE_ORIGINS)),
    check('catalog_sources_mapping_check', sql`(${t.kind} = 'mapped_v1') = (${t.mapping} is not null)`),
    check('catalog_sources_adapter_key_check', sql`${t.kind} = 'mapped_v1' or ${t.encryptedApiKey} is not null`),
  ],
)
