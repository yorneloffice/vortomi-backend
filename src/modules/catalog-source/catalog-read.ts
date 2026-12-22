import type { ExternalCatalog } from './external-catalog.ts'

/** Why a company's system could not be read, as the panel says it (error-messages.ts there). */
export type CatalogFailure =
  | 'catalog_url_invalid'
  | 'catalog_url_private'
  | 'catalog_unreachable'
  | 'catalog_redirected'
  | 'catalog_denied'
  | 'catalog_http_error'
  | 'catalog_not_json'
  | 'catalog_too_large'
  | 'catalog_paged'
  | 'catalog_no_products'
  | 'catalog_fields_missing'

/** Why a read failed, without anything of the request (never the key nor the address). */
export class CatalogSourceError extends Error {
  readonly code: CatalogFailure

  constructor(
    message: string,
    readonly status: number | null,
    /** Seconds the system asked us to wait (429), when it said. */
    readonly retryAfterSeconds: number | null = null,
    code?: CatalogFailure,
  ) {
    super(message)
    this.name = 'CatalogSourceError'
    this.code = code ?? codeOf(status)
  }
}

function codeOf(status: number | null): CatalogFailure {
  if (status === null) return 'catalog_unreachable'
  return status === 401 || status === 403 ? 'catalog_denied' : 'catalog_http_error'
}

export interface CatalogRead {
  catalog: ExternalCatalog
  /** What the system says is left of its per-minute budget (x-ratelimit-remaining), when it says. */
  remaining: number | null
}
