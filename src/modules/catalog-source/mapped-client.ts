import type { CatalogAuth, CatalogMapping } from '../../db/schema/index.ts'
import { type CatalogRead, CatalogSourceError } from './catalog-read.ts'
import { hasMorePages } from './catalog-detect.ts'
import { toMappedCatalog } from './catalog-mapping.ts'
import type { PublicGet, PublicResponse } from './public-http.ts'

/** A system that says it is busy (503) is asked again, with growing waits. */
const RETRY_WAITS_MS = [500, 1_000, 2_000]

export interface RawCatalog {
  payload: unknown
  headers: Record<string, string>
  auth: CatalogAuth
}

/** One read of a company's own API with the mapping it confirmed. Never logs or returns the key. */
export async function readMappedCatalog(url: string, apiKey: string | null, mapping: CatalogMapping, get: PublicGet): Promise<CatalogRead> {
  const { payload, headers } = parsed(await patiently(() => get(url, authHeaders(mapping.auth, apiKey))), mapping.auth)
  const { catalog, skipped } = toMappedCatalog(payload, mapping)
  const left = Number(headers['x-ratelimit-remaining'])
  // Grown past one page since it was connected: the agent is told the list may be incomplete.
  const partial = hasMorePages(payload, headers, catalog.products.length + skipped)
  return { catalog: partial ? { ...catalog, partial } : catalog, remaining: headers['x-ratelimit-remaining'] && Number.isFinite(left) ? left : null }
}

async function patiently(ask: () => Promise<PublicResponse>): Promise<PublicResponse> {
  for (const wait of RETRY_WAITS_MS) {
    const response = await ask()
    if (response.status !== 503) return response
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
  return ask()
}

/**
 * A first read, before anything is known of the API: with a key, the two usual ways of sending it
 * are tried and the one the system accepts is kept.
 */
export async function readUnknownCatalog(url: string, apiKey: string | null, get: PublicGet): Promise<RawCatalog> {
  if (!apiKey) return parsed(await get(url, {}), 'none')
  const first = await get(url, authHeaders('bearer', apiKey))
  if (first.status !== 401 && first.status !== 403) return parsed(first, 'bearer')
  return parsed(await get(url, authHeaders('x_api_key', apiKey)), 'x_api_key')
}

function authHeaders(auth: CatalogAuth, apiKey: string | null): Record<string, string> {
  if (!apiKey || auth === 'none') return {}
  return auth === 'bearer' ? { authorization: `Bearer ${apiKey}` } : { 'x-api-key': apiKey }
}

function parsed(response: PublicResponse, auth: CatalogAuth): RawCatalog {
  const { status, headers, body } = response
  if (status >= 300 && status < 400) throw new CatalogSourceError(`Catalog source redirects (${status})`, status, null, 'catalog_redirected')
  if (status === 429) throw new CatalogSourceError('Catalog source rate limit reached', 429, Number(headers['retry-after']) || null)
  if (status < 200 || status >= 300) throw new CatalogSourceError(`Catalog source answered ${status}`, status)
  try {
    return { payload: JSON.parse(body.replace(/^\uFEFF/, '')) as unknown, headers, auth }
  } catch {
    throw new CatalogSourceError('Catalog source did not answer JSON', status, null, 'catalog_not_json')
  }
}
