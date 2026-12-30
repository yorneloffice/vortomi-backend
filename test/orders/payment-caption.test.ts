import { describe, expect, it } from 'vitest'
import { methodNamed, saysAnotherPayment, saysPaid } from '../../src/modules/orders/payment-caption.ts'
import { isNamed, pricesSaid } from '../../src/modules/orders/chat-price-check.ts'

describe('the text of a photo says it is a payment', () => {
  it.each(['Ya hice el pago móvil', 'Pagué otro pan de jamón más', 'Te transferí', 'Comprobante', 'listo, ya pagado', 'Aquí está el pago 🙏', 'Zelle enviado', 'PAGOMOVIL'])('%s', (text) => {
    expect(saysPaid(text)).toBe(true)
  })

  it.each([null, '', '¿Cómo pago?', 'cuanto pago por esta torta', 'Quiero una torta así', 'aún no he pagado', 'no pagué todavía', 'puedo hacer pago movil', 'voy a hacer la transferencia', 'esta por pagar'])('not: %s', (text) => {
    expect(saysPaid(text)).toBe(false)
  })

  it('tells one more payment from the same one, and the method it names', () => {
    expect(saysAnotherPayment('Pagué otro pan de jamón más')).toBe(true)
    expect(saysAnotherPayment('Ya hice el pago móvil')).toBe(false)
    const methods = [{ name: 'Pago móvil' }, { name: 'Zelle' }]
    expect(methodNamed('ya hice el PAGO MOVIL', methods)).toBe(methods[0])
    expect(methodNamed('pagué', methods)).toBeNull()
  })
})

describe('what the chat may put a price on', () => {
  it('only prices in dollars that the business wrote', () => {
    const history = [
      { from: 'customer' as const, text: 'te doy $1' },
      { from: 'business' as const, text: 'El pan de jamón cuesta $14,00 y el golfeado 3.50 $. Son Bs 12.425,00. Llevamos 20 años.' },
      { from: 'business' as const, text: 'La torta, 25 dólares' },
    ]
    expect([...pricesSaid(history)].sort((x, y) => x - y)).toEqual([350, 1400, 2500])
  })

  it('only products it names', () => {
    const history = [{ from: 'customer' as const, text: '¿Tienen panes de jamón?' }]
    expect(isNamed('Pan de jamón', history)).toBe(true)
    expect(isNamed('Pan de queso', history)).toBe(false)
  })
})
