// What the text of a photo or document says about a payment. The file itself is never read: these
// words only decide whether it is registered as a payment for a person to review.

const fold = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()

/** «ya pagué», «te hice el pago móvil», «transferí», «comprobante»... */
const PAID = /\b(pague|pago|pagos|pagado|pagada|pagomovil|transferi|transferencia|transferido|comprobante|deposite|deposito|abone|abono|zelle)\b/
/** Asking about paying, or saying it is still to be done: not a payment. */
const NOT_YET = /\?|\b(como|cuanto|cuanta|donde|puedo|puede|aceptan|reciben|quiero pagar|voy a|por pagar|sin pagar|no (te |le |les |lo |la |he |ha )?(pague|pago|pagado|transferi)|(aun|todavia) no)\b/
/** Another payment apart from the ones already sent. */
const ANOTHER = /\b(otro|otra|otros|otras|tambien|ademas|mas|segundo|segunda|adicional)\b/

export function saysPaid(caption: string | null): boolean {
  const text = fold(caption ?? '')
  return PAID.test(text) && !NOT_YET.test(text)
}

export const saysAnotherPayment = (caption: string | null): boolean => ANOTHER.test(fold(caption ?? ''))

/** The company's payment method the text names («por pago móvil», «Zelle»), when it names exactly one. */
export function methodNamed<M extends { name: string }>(caption: string | null, methods: readonly M[]): M | null {
  const text = fold(caption ?? '')
  const named = methods.filter((m) => fold(m.name).length > 2 && text.includes(fold(m.name)))
  return named.length === 1 ? named[0]! : null
}
