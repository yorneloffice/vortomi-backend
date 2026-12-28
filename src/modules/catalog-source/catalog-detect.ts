import type { CatalogCurrency } from '../../db/schema/enums.ts'
import { type FieldChoice, isDay, isRecord, parseAmount, parseRate, textOf, valueAt } from './catalog-mapping.ts'

// Finds, in an answer we have never seen, the list of products and which field is what. It only
// suggests: the company confirms it in the panel, and from then on the reading is fixed.

const LIST_DEPTH = 3
const FIELD_DEPTH = 3
const MAX_FIELDS = 60
/** Products looked at to tell what each field holds. */
const SAMPLE = 50
/** Products shown in the panel's preview. */
const SHOWN = 5

export interface DetectedField {
  path: string
  kind: 'text' | 'number' | 'boolean'
  /** This field in the first products, already read: the panel shows it as is, it parses nothing. */
  samples: { text: string | null; amount: number | null }[]
}

export type FieldSuggestion = { [K in keyof FieldChoice]: FieldChoice[K] | null }

export interface DetectedList {
  listPath: string[]
  count: number
  fields: DetectedField[]
  /** Amounts of the answer outside its products, where a system says its rate of the day. */
  general: DetectedField[]
  id: string | null
  suggestion: FieldSuggestion
}

/** «precioVenta», «Precio-Venta» → "precio_venta". */
const normalized = (key: string) =>
  key
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z\d]+/g, '_')

/** Patterns from best to worst; the first that matches decides how good a field is. */
const NAME = [/^(nombre|name)$/, /^(titulo|title)$/, /^(producto|product|articulo|item)(_(nombre|name))?$/, /^(nombre|name)_/, /_(nombre|name)$/, /^(descripcion|description)$/]
const PRICE = [
  /^(precio|price)_(usd|dolar|dolares)$/, /^(precio|price)$/, /^(precio_(de_)?venta|pvp|selling_price|sale_price)/, /(precio|price|pvp)/, /^(valor|monto|tarifa|amount)$/,
  // Nested: { precio: { usd: 6.5 } }.
  /^(usd|dolares)$/,
]
/** What the company pays, charged before or charges resellers: never suggested as the price to tell a customer. */
const NOT_THE_PRICE = /(cost|compra|purchase|anterior|old|antes|before|compare|mayor|wholesale|descuento|discount)|(^|_)(iva|tax)(_|$)/
const STOCK = [/^(stock|existencia|existencias)$/, /(stock|existencia)/, /^(cantidad|quantity|qty|inventario|inventory|disponibles|unidades)/]
const AVAILABLE = [/^(disponible|available|in_stock|instock|en_stock)$/, /(disponible|available)/, /^(activo|active|habilitado|enabled|visible)$/]
/** What tells alike products apart, from the most to the least telling. */
const DETAIL = [/^(talla|size)$/, /^(presentacion|presentation|variante|variant)$/, /^(tamano|medida|formato)$/, /^(tipo|type)$/, /^(unidad|unit)$/, /^(modelo|model|color)$/]
const RATE = [/(tasa|rate|bcv|cambio)/, /^(dolar|dollar|usd)(_|$)/]
const NOT_THE_RATE = /(iva|tax|impuesto|interes|interest|descuento|discount|euro?s?)(_|$)/
const DATE = /(fecha|date|updated|actualiz)/
const ID = [/^_?id$/, /^(codigo|code|sku|uuid|slug|ref|referencia)$/, /^(id|codigo)_|_(id|codigo)$/]

const lastKey = (path: string) => normalized(path.slice(path.lastIndexOf('.') + 1))

/** The best field for a role: by pattern first, then the one nearest to the product itself. */
function best(fields: readonly { path: string }[], patterns: RegExp[]): string | null {
  let found: { path: string; score: number } | null = null
  for (const field of fields) {
    // By its own key, or by the whole path: { precio: { venta: 6.5 } } reads «precio_venta».
    const rank = patterns.findIndex((p) => p.test(lastKey(field.path)) || p.test(normalized(field.path)))
    if (rank < 0) continue
    // «categoria.nombre» names the category: a nested field loses to any direct one.
    const score = rank + (field.path.split('.').length - 1) * 10
    if (!found || score < found.score) found = { path: field.path, score }
  }
  return found?.path ?? null
}

/** The list of products of an answer, or null when nothing in it looks like one. */
export function detectList(payload: unknown): DetectedList | null {
  let found: (DetectedList & { score: number }) | null = null
  const general = generalAmounts(payload)
  const rate = best(general.filter((f) => !NOT_THE_RATE.test(normalized(f.path)) && parseRate(valueAt(payload, f.path)) !== null), RATE)
  for (const { path, items } of listsIn(payload)) {
    const fields = fieldsOf(items)
    const numbers = fields.filter((f) => f.kind === 'number')
    const texts = fields.filter((f) => f.kind === 'text')
    const name = best(texts, NAME)
    const prices = numbers.filter((f) => !NOT_THE_PRICE.test(normalized(f.path)))
    const price = best(prices, PRICE)
    const currency = price ? currencyOf(price, fields) : null
    const score = (price ? 4 : 0) + (name ? 2 : 0) + (numbers.length ? 1 : 0)
    if (!texts.length || !numbers.length) continue
    if (found && (found.score > score || (found.score === score && found.count >= items.length))) continue
    found = {
      score,
      listPath: path,
      count: items.length,
      fields,
      general,
      id: best(fields.filter((f) => f.kind !== 'boolean'), ID),
      suggestion: {
        name,
        price,
        currency,
        stock: best(numbers, STOCK),
        available: best(fields.filter((f) => f.kind === 'boolean'), AVAILABLE),
        detail: best(fields.filter((f) => f.kind !== 'boolean' && f.path !== name && varies(items, f.path)), DETAIL),
        rate,
        otherPrice: rate && price && currency ? inTheOther(currency, prices.filter((f) => f.path !== price)) : null,
      },
    }
  }
  if (!found) return null
  const { score: _score, ...list } = found
  return list
}

/** Every list of objects in the answer, with the keys that lead to it. */
function listsIn(payload: unknown): { path: string[]; items: Record<string, unknown>[] }[] {
  const lists: { path: string[]; items: Record<string, unknown>[] }[] = []
  const look = (value: unknown, path: string[]) => {
    if (Array.isArray(value)) {
      if (value.length && value.every(isRecord)) lists.push({ path, items: value })
    } else if (isRecord(value) && path.length < LIST_DEPTH) {
      for (const [key, inner] of Object.entries(value)) look(inner, [...path, key])
    }
  }
  look(payload, [])
  return lists
}

/** Whether a field says different things of different products: «type: simple» in all of them tells nothing apart. */
const varies = (items: Record<string, unknown>[], path: string) => new Set(items.slice(0, SAMPLE).map((item) => textOf(valueAt(item, path)))).size > 1

/** The same price in the currency the main one is not in, only when its name says so. */
function inTheOther(currency: CatalogCurrency, prices: DetectedField[]): string | null {
  const other = currency === 'USD' ? BOLIVARS : DOLLARS
  return best(prices.filter((f) => other.test(normalized(f.path))), PRICE)
}

/** The amounts at the top of an answer, outside every list. */
function generalAmounts(payload: unknown): DetectedField[] {
  if (!isRecord(payload)) return []
  return [...plainPaths([payload])].filter((path) => typeof valueAt(payload, path) !== 'boolean' && parseAmount(valueAt(payload, path)) !== null).map((path) => ({ path, kind: 'number', samples: [sampleOf(valueAt(payload, path))] }))
}

/** The date said next to a rate («tasa.fecha» for «tasa.valor»), when there is one. */
export function rateDateBeside(payload: unknown, rate: string): string | null {
  const parent = rate.slice(0, rate.lastIndexOf('.') + 1)
  const beside = parent ? valueAt(payload, parent.slice(0, -1)) : payload
  if (!isRecord(beside)) return null
  const key = Object.keys(beside).find((k) => !k.includes('.') && DATE.test(normalized(k)) && isDay(beside[k]))
  return key ? parent + key : null
}

/** The paths to every plain value of some objects: lists inside them are left out. */
function plainPaths(objects: Record<string, unknown>[]): Set<string> {
  const paths = new Set<string>()
  const collect = (value: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [key, inner] of Object.entries(value)) {
      // A dot in a key could not be told from a path.
      if (paths.size >= MAX_FIELDS || !key || key.includes('.') || Array.isArray(inner)) continue
      const path = prefix + key
      if (isRecord(inner)) {
        if (depth < FIELD_DEPTH) collect(inner, `${path}.`, depth + 1)
      } else if (inner !== null && inner !== '' && path.length <= 200) paths.add(path)
    }
  }
  for (const object of objects) collect(object, '', 1)
  return paths
}

/** The fields of the first products that hold one plain value, with what they hold. */
function fieldsOf(items: Record<string, unknown>[]): DetectedField[] {
  const sample = items.slice(0, SAMPLE)
  return [...plainPaths(sample)].map((path) => {
    const values = sample.map((item) => valueAt(item, path)).filter((v) => v !== undefined && v !== null && v !== '')
    const kind = values.every((v) => typeof v === 'boolean') ? 'boolean' : values.every((v) => parseAmount(v) !== null) ? 'number' : 'text'
    return { path, kind, samples: items.slice(0, SHOWN).map((item) => sampleOf(valueAt(item, path))) }
  })
}

function sampleOf(value: unknown): { text: string | null; amount: number | null } {
  if (typeof value === 'boolean') return { text: value ? 'Sí' : 'No', amount: null }
  return { text: textOf(value)?.slice(0, 80) ?? null, amount: parseAmount(value) }
}

const DOLLARS = /(^|_)(usd|dolar|dolares|dollar|dollars)(_|$)/
const BOLIVARS = /(^|_)(bs|ves|vef|bolivar|bolivares)(_|$)/

/** Only when the API says it, in the field's name or in a currency field: a guess here would give wrong prices. */
function currencyOf(price: string, fields: DetectedField[]): CatalogCurrency | null {
  const path = normalized(price)
  if (DOLLARS.test(path)) return 'USD'
  if (BOLIVARS.test(path)) return 'VES'
  const said = fields.find((f) => /^(moneda|currency|divisa)$/.test(lastKey(f.path)))?.samples.flatMap((s) => (s.text ? [normalized(s.text)] : [])) ?? []
  if (said.length && said.every((s) => DOLLARS.test(s))) return 'USD'
  if (said.length && said.every((s) => BOLIVARS.test(s))) return 'VES'
  return null
}

/** Whether the answer says there are more products in other pages. */
export function hasMorePages(payload: unknown, headers: Record<string, string>, count: number): boolean {
  if (/rel="?next"?/i.test(headers['link'] ?? '') || Number(headers['x-wp-totalpages']) > 1) return true
  if (!isRecord(payload)) return false
  const places = [payload, ...['meta', 'pagination', 'paginacion', 'links', 'info', 'paging', 'page_info', 'pageInfo'].map((k) => payload[k]).filter(isRecord)]
  return places.some((place) =>
    Object.entries(place).some(([key, value]) => {
      const name = normalized(key)
      if (/^(next|siguiente|next_page|next_page_url|next_cursor|proxima)$/.test(name)) return typeof value === 'string' ? value !== '' : typeof value === 'number' ? value > 0 : isRecord(value)
      if (/^(has_more|has_next|has_next_page|hay_mas)$/.test(name)) return value === true
      if (/^(last_page|total_pages|page_count|total_paginas|paginas)$/.test(name)) return Number(value) > 1
      return /^(total|total_count|total_items|total_results|total_productos)$/.test(name) && typeof value === 'number' && Number.isInteger(value) && value > count
    }),
  )
}
