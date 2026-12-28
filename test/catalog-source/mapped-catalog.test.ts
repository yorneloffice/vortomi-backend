// Any company's own API: which list and fields it holds is found (only suggested), amounts are read
// as systems write them, what cannot be sold is left out, and only public addresses are reached.
import { describe, expect, it } from 'vitest'
import { externalCatalog } from '../../src/modules/agent/agent-catalog.ts'
import { detectList, hasMorePages } from '../../src/modules/catalog-source/catalog-detect.ts'
import { parseAmount, toMappedCatalog } from '../../src/modules/catalog-source/catalog-mapping.ts'
import { CatalogSourceError } from '../../src/modules/catalog-source/catalog-read.ts'
import { isPublicAddress, parsePublicUrl, publicGet } from '../../src/modules/catalog-source/public-http.ts'
import { testCatalogRules } from '../helpers/platform.ts'

const MAPPING = { name: 'nombre', price: 'precio', currency: 'USD' as const, stock: 'stock', available: null, listPath: [], id: 'id' }
const cached = (catalog: ReturnType<typeof toMappedCatalog>['catalog']) => ({ ...catalog, fetchedAt: new Date(0), stale: false })
const codeOf = (work: () => unknown): string | null => {
  try {
    work()
    return null
  } catch (error) {
    return error instanceof CatalogSourceError ? error.code : 'other'
  }
}

describe('reading amounts', () => {
  it.each([
    [6.5, 6.5], ['6.50', 6.5], ['6,50', 6.5], ['$ 6,50', 6.5], ['12.00 USD', 12], ['Bs. 1.234,56', 1234.56], ['1,234.56', 1234.56],
    ['1,250', 1250], ['0,500', 0.5], ['1.250', 1.25], ['1.234.567', 1234567], ['-3', -3], ['', null], ['agotado', null], ['2026-12-22', null], [null, null], [Number.NaN, null],
  ])('%s → %s', (value, amount) => {
    expect(parseAmount(value)).toBe(amount)
  })
})

describe('finding the products', () => {
  it('finds the list inside the answer and suggests each field, never the cost as the price', () => {
    const found = detectList({
      ok: true,
      categorias: [{ id: 1, nombre: 'Café' }],
      data: { productos: [{ id: 7, nombre: 'Café 500 g', precio_costo: 4, precio_venta: '6,50', stock: 18, activo: true, categoria: { nombre: 'Café' }, fotos: ['a'] }] },
    })
    expect(found).toMatchObject({ listPath: ['data', 'productos'], count: 1, id: 'id' })
    expect(found!.suggestion).toEqual({ name: 'nombre', price: 'precio_venta', currency: null, stock: 'stock', available: 'activo' })
    expect(found!.fields.find((f) => f.path === 'precio_venta')).toEqual({ path: 'precio_venta', kind: 'number', samples: [{ text: '6,50', amount: 6.5 }] })
    expect(found!.fields.map((f) => f.path)).toContain('categoria.nombre')
  })

  it('says the currency only when the API does', () => {
    const currency = (product: object) => detectList([{ name: 'Pan', ...product }])!.suggestion.currency
    expect(currency({ price: 1 })).toBeNull()
    expect(currency({ precio_usd: 1, precio_bs: 800 })).toBe('USD')
    expect(currency({ precio_bs: 800 })).toBe('VES')
    expect(currency({ price: 1, currency: 'USD' })).toBe('USD')
    expect(currency({ precio: { usd: 1 } })).toBe('USD')
  })

  it('an answer without products is not taken for one', () => {
    for (const payload of [null, 'hola', {}, [], { productos: [] }, [1, 2], [{ nombre: 'Sin precio' }]]) expect(detectList(payload)).toBeNull()
  })

  it('notices that there are more pages', () => {
    expect(hasMorePages({ data: [], next: 'https://x.test/2' }, {}, 10)).toBe(true)
    expect(hasMorePages({ meta: { last_page: 3 } }, {}, 10)).toBe(true)
    expect(hasMorePages({ total: 40 }, {}, 10)).toBe(true)
    expect(hasMorePages([], { 'x-wp-totalpages': '2' }, 10)).toBe(true)
    expect(hasMorePages({ total: 10, next: null, meta: { last_page: 1 } }, {}, 10)).toBe(false)
  })
})

describe('reading with the confirmed fields', () => {
  it('leaves out what has no name or price, and knows what is sold out', () => {
    const { catalog, skipped } = toMappedCatalog(
      [
        { id: 1, nombre: ' Pan  dulce ', precio: '2.5', stock: 3, visible: true },
        { id: 2, nombre: 'Torta', precio: 9, stock: 0, visible: true },
        { id: 3, nombre: 'Oculto', precio: 9, stock: 5, visible: false },
        { id: 4, nombre: 'Sin precio', precio: 0 },
        { id: 5, precio: 3 },
        null,
      ],
      { ...MAPPING, available: 'visible' },
    )
    expect(skipped).toBe(3)
    expect(catalog.products).toEqual([
      { id: '1', name: 'Pan dulce', kind: 'unit', priceUsd: 2.5, priceVes: null, available: true, stock: 3 },
      { id: '2', name: 'Torta', kind: 'unit', priceUsd: 9, priceVes: null, available: false, stock: 0 },
      { id: '3', name: 'Oculto', kind: 'unit', priceUsd: 9, priceVes: null, available: false, stock: 5 },
    ])
  })

  it('fails, instead of saying they sell nothing, when the API changed its fields', () => {
    expect(codeOf(() => toMappedCatalog([{ titulo: 'Pan', monto: 2 }], MAPPING))).toBe('catalog_fields_missing')
    expect(codeOf(() => toMappedCatalog({ items: [] }, MAPPING))).toBe('catalog_fields_missing')
    expect(toMappedCatalog([], MAPPING).catalog.products).toEqual([])
    expect(codeOf(() => toMappedCatalog([{ nombre: 'x', precio: 1 }], { ...MAPPING, name: '__proto__.nombre' }))).toBe('catalog_fields_missing')
  })

  it('prices in bolívares become dollars at the company rate, and the order charges what was said', async () => {
    const { catalog } = toMappedCatalog([{ id: 1, nombre: 'Pan', precio: 1000 }], { ...MAPPING, currency: 'VES' })
    const agent = externalCatalog(testCatalogRules, cached(catalog), { from: 'company', bsPerUsd: '888.00' })
    expect((await agent.search('pan')).products).toEqual([expect.objectContaining({ priceUsd: '1.13', priceBs: '1003.44', availability: 'available' })])
    expect(await agent.resolve('Pan')).toMatchObject({ unitPriceCents: 113 })
    // Without a rate there is no price to give: the agent does not invent one.
    expect(await externalCatalog(testCatalogRules, cached(catalog), { from: 'company', bsPerUsd: null }).search('pan')).toMatchObject({ products: [], unavailable: true })
  })
})

describe('only public addresses', () => {
  it('tells public from private, however it is written', () => {
    for (const ip of ['8.8.8.8', '190.6.1.1', '2606:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true)
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', 'nope'])
      expect(isPublicAddress(ip), ip).toBe(false)
  })

  it('refuses what is not a plain https address, before connecting', () => {
    for (const url of ['http://api.test/p', 'ftp://api.test', 'api.test/p', 'https://user:pass@api.test/p', 'javascript:alert(1)']) expect(codeOf(() => parsePublicUrl(url)), url).toBe('catalog_url_invalid')
    for (const url of ['https://127.0.0.1/p', 'https://127.1/p', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/p', 'https://[::ffff:127.0.0.1]/', 'https://169.254.169.254/latest']) expect(codeOf(() => parsePublicUrl(url)), url).toBe('catalog_url_private')
    expect(parsePublicUrl('https://api.test/p?x=1#y').href).toBe('https://api.test/p?x=1')
  })

  it('refuses a name that leads to a private address', async () => {
    await expect(publicGet('https://localhost/p', {})).rejects.toMatchObject({ code: 'catalog_url_private' })
  })
})
