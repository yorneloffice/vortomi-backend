import type { Database } from '../../db/client.ts'
import type { CatalogSources } from '../catalog-source/catalog-sources.ts'
import type { Platform } from '../knowledge/platform.ts'
import { type AgentCatalog, catalogRules, externalCatalog, inventoryCatalog } from './agent-catalog.ts'

export interface CompanyCatalogSource {
  db: Database
  platform: Platform
  /** Companies whose catalog lives in their own system; without it, every company uses its inventory. */
  catalogs?: Pick<CatalogSources, 'lookup'> | undefined
}

/**
 * What a company sells: its own system when it has one connected, priced at its rate or the company's
 * one («Usar la tasa de mi sistema»); Vortomi's inventory otherwise.
 */
export async function companyCatalog({ db, platform, catalogs }: CompanyCatalogSource, tenantId: string, companyRate: string | null, useSystemRate: boolean): Promise<AgentCatalog> {
  const rules = catalogRules(platform)
  const lookup = (await catalogs?.lookup(tenantId)) ?? { source: 'inventory' as const }
  if (lookup.source === 'inventory') return inventoryCatalog(rules, db, tenantId, companyRate)
  // A system without a rate of its own is priced at the company's, whatever that switch says.
  const ownRate = useSystemRate && (lookup.catalog === null || lookup.catalog.bsPerUsd !== null)
  return externalCatalog(rules, lookup.catalog, ownRate ? { from: 'system' } : { from: 'company', bsPerUsd: companyRate })
}
