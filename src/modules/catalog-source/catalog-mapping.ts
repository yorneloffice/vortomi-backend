import { z } from 'zod'
import { CATALOG_CURRENCIES, type CatalogCurrency } from '../../db/schema/enums.ts'
import type { CatalogMapping } from '../../db/schema/index.ts'
import { CatalogSourceError } from './catalog-read.ts'
import type { ExternalCatalog, ExternalProduct } from './external-catalog.ts'

/** Which fields of a company's API are what we need: paths of keys joined with dots («precio.venta»). */
const fieldPath = z.string().min(1).max(200)

/** What the company confirms in the panel. */
export const fieldChoiceInput = z
  .object({
    name: fieldPath,
    price: fieldPath,
    currency: z.enum(CATALOG_CURRENCIES),
    stock: fieldPath.nullable(),
    available: fieldPath.nullable(),
    detail: fieldPath.nullable().default(null),
    otherPrice: fieldPath.nullable().default(null),
    rate: fieldPath.nullable().default(null),
  })
  // Two prices only agree at the rate the system made them with.
  .refine((f) => f.otherPrice === null || (f.rate !== null && f.otherPrice !== f.price), { path: ['otherPrice'] })
export type FieldChoice = z.infer<typeof fieldChoiceInput>

const MAX_PRODUCTS = 5_000
const MAX_NAME = 200

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The value at a path; undefined when any key of it is missing. Own keys only. */
export function valueAt(item: unknown, path: string | readonly string[]): unknown {
  let value = item
  for (const key of typeof path === 'string' ? path.split('.') : path) {
    if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

/**
 * An amount as systems write it: 6.5, "6.50", "$ 6,50", "1.234,56", "1,234.56". With both signs the
 * last one is the decimal; a lone comma before exactly three digits separates thousands ("1,250"),
 * a lone point never does (that is how machines write decimals). Null: not an amount.
 */
export function parseAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/^(?:bs\.?|usd|ves|ref\.?|\$)+\s*|\s*(?:bs\.?|usd|ves|\$)$/gi, '').replace(/\s/g, '')
  if (!/^-?\d[\d.,]*$/.test(text)) return null
  const comma = text.lastIndexOf(',')
  const point = text.lastIndexOf('.')
  let decimal: ',' | '.' | null
  if (comma >= 0 && point >= 0) decimal = comma > point ? ',' : '.'
  else if (comma >= 0) decimal = text.indexOf(',') === comma && !/^-?[1-9]\d{0,2},\d{3}$/.test(text) ? ',' : null
  else decimal = point >= 0 && text.indexOf('.') === point ? '.' : null
  const thousands = decimal === ',' ? /\./g : decimal === '.' ? /,/g : /[.,]/g
  const amount = Number(text.replace(thousands, '').replace(',', '.'))
  return Number.isFinite(amount) ? amount : null
}

/** A rate as the system gives it: bolívares per dollar, above zero; null when it is not one. */
export function parseRate(value: unknown): number | null {
  const rate = parseAmount(value)
  return rate !== null && rate > 0 ? rate : null
}

/** A product's text, on one line and cut to a sane length; null when there is none. */
export function textOf(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME)
  return text || null
}

export interface MappedCatalog {
  catalog: ExternalCatalog
  /** Products left out: without a name or without a price above zero. */
  skipped: number
}

/** A company's answer, read with its mapping. A product that cannot be sold as it comes is left out. */
export function toMappedCatalog(payload: unknown, mapping: Omit<CatalogMapping, 'auth'>): MappedCatalog {
  const list = mapping.listPath.length ? valueAt(payload, mapping.listPath) : payload
  if (!Array.isArray(list)) throw new CatalogSourceError('Catalog source no longer has its product list', 200, null, 'catalog_fields_missing')
  if (list.length > MAX_PRODUCTS) throw new CatalogSourceError('Catalog source has too many products', 200, null, 'catalog_too_large')
  const products = list.map((item) => toProduct(item, mapping)).filter((p) => p !== null)
  // Every product unusable means the fields changed, not that the company sells nothing.
  if (list.length && !products.length) throw new CatalogSourceError('Catalog source has no product with a name and a price', 200, null, 'catalog_fields_missing')
  return { catalog: { ...rateOf(payload, mapping), products }, skipped: list.length - products.length }
}

/** The system's own rate. Chosen and no longer there, the API changed: prices are not made up with another one. */
function rateOf(payload: unknown, mapping: Omit<CatalogMapping, 'auth'>): Pick<ExternalCatalog, 'bsPerUsd' | 'rateDate'> {
  if (!mapping.rate) return { bsPerUsd: null, rateDate: null }
  const bsPerUsd = parseRate(valueAt(payload, mapping.rate))
  if (bsPerUsd === null) throw new CatalogSourceError('Catalog source no longer has its rate', 200, null, 'catalog_fields_missing')
  const date = mapping.rateDate ? valueAt(payload, mapping.rateDate) : null
  return { bsPerUsd, rateDate: isDay(date) ? date : null }
}

/** A date the panel can show without guessing the order of its parts: «2026-10-28…». */
export const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value))

function toProduct(item: unknown, mapping: Omit<CatalogMapping, 'auth'>): ExternalProduct | null {
  const name = textOf(valueAt(item, mapping.name))
  const price = parseAmount(valueAt(item, mapping.price))
  if (!name || price === null || price <= 0) return null
  const counted = mapping.stock ? parseAmount(valueAt(item, mapping.stock)) : null
  const stock = counted === null ? null : Math.max(0, counted)
  const offered = !mapping.available || valueAt(item, mapping.available) !== false
  return {
    id: ((mapping.id ? textOf(valueAt(item, mapping.id)) : null) ?? name).slice(0, 100),
    name,
    detail: mapping.detail ? textOf(valueAt(item, mapping.detail)) : null,
    ...pricesIn(mapping.currency, price, mapping.otherPrice ? parseAmount(valueAt(item, mapping.otherPrice)) : null),
    available: offered && (stock === null || stock > 0),
    stock,
  }
}

function pricesIn(currency: CatalogCurrency, price: number, given: number | null): Pick<ExternalProduct, 'priceUsd' | 'priceVes'> {
  const other = given !== null && given > 0 ? given : null
  return currency === 'USD' ? { priceUsd: price, priceVes: other } : { priceUsd: other, priceVes: price }
}
