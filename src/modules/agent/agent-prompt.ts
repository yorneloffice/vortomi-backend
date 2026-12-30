import { type AgentTone, DECIMAL_SALE_UNITS, type Fulfillment, type OrderStatus, type SaleUnit } from '../../db/schema/enums.ts'
import type { BusinessDay } from '../../db/schema/workspace.ts'
import type { DeliveryView } from '../delivery/delivery-service.ts'
import { type AgentSheets, type CompanyContent, areaLines, factLines, handedOffAreas, sheetLines, sheetsFor } from '../knowledge/company-content.ts'
import { renderInstructions } from '../knowledge/instructions.ts'
import { fill } from '../knowledge/placeholders.ts'
import type { Platform } from '../knowledge/platform.ts'
import type { LiveData, RuleCondition } from '../knowledge/platform.schema.ts'
import type { PaymentMethodView } from '../payment-methods/payment-method-service.ts'

// The agent's instructions, written once per answer: the rules and texts are the platform's
// (knowledge/platform) and the data is the company's own. Everything here is that company's public
// information: nothing of other conversations or other companies.

export interface PromptFacts {
  companyName: string
  assistantName: string
  tone: AgentTone
  /** What the company wrote and chose: short facts, information sheets, who attends each area. */
  content: CompanyContent
  hours: readonly BusinessDay[]
  openNow: boolean
  /** Bolívares per dollar, as text ("887.30"); null when the company has no rate yet. */
  bsPerUsd: string | null
  /** Catalog matches for the customer's last messages, searched before asking (JSON); none when they named no product. */
  catalog?: string
  /** The company's own product system cannot be read right now. */
  catalogUnavailable?: boolean
  /** The business has not written in this conversation yet: the agent introduces itself. */
  firstReply?: boolean
  /** How the company delivers (Ajustes → Delivery). */
  delivery?: DeliveryView
  /** How customers can pay: the visible methods (Métodos de pago). */
  paymentMethods?: PaymentMethodView[]
  /** This customer's latest orders, newest first. */
  orders?: OrderFact[]
  /** An order of theirs is in progress: the agent only tells how it is going and passes anything else on. */
  followUp?: boolean
}

/** An order as the agent tells it: what was ordered, how it is received and where it stands. */
export interface OrderFact {
  status: OrderStatus
  /** Null: not agreed yet (an order opened by a payment). */
  fulfillment: Fulfillment | null
  /** "2 × Recarga 19L, 0.75 kg of Queso blanco" */
  items: string
  /** Day it was placed, on the company's calendar (yyyy-mm-dd). */
  placedOn: string
}

/** "2 × Recarga 19L", or "0.75 kg of Queso blanco" for what is sold by weight, length... */
export function orderLineText(line: { name: string; quantity: number; saleUnit: SaleUnit }): string {
  return DECIMAL_SALE_UNITS.includes(line.saleUnit) ? `${line.quantity} ${line.saleUnit} of ${line.name}` : `${line.quantity} × ${line.name}`
}

/** The customer's orders and how each one is going; nothing when they never ordered here. */
export function ordersText({ texts, fragments }: LiveData['orders'], orders: readonly OrderFact[] | undefined): string {
  if (!orders?.length) return ''
  const list = orders.map((o) => fill(texts.line, { date: o.placedOn, fulfillment: fragments[o.fulfillment ?? 'to_agree'], items: o.items, status: fragments[o.status] }))
  return [texts.list, ...list].join('\n')
}

const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']

/** "Lunes 08:00-17:00; Domingo cerrado", or nothing when the company never set its hours. */
export function hoursText(hours: readonly BusinessDay[]): string {
  if (!hours.length) return ''
  return [...hours]
    .sort((a, b) => ((a.day + 6) % 7) - ((b.day + 6) % 7))
    .map((d) => `${DAYS[d.day]} ${d.open && d.close ? `${d.open}-${d.close}` : 'cerrado'}`)
    .join('; ')
}

/** The agent's instructions for one answer: the platform's rules, filled with the company's own data. */
export function systemPrompt(platform: Platform, facts: PromptFacts): string {
  const { live, settings } = platform
  // With an order in progress it only tells how that order goes: the sheets have no use there.
  const sheets = facts.followUp ? { given: 'none' as const, documents: [] } : sheetsFor(platform, facts.content)
  const nothingWritten = facts.content.documents.length ? '' : live.business_info.texts.not_set
  return renderInstructions(platform, {
    values: {
      assistant_name: facts.assistantName,
      company_name: facts.companyName,
      tone: settings.company_options.tone.options.find((o) => o.value === facts.tone)!.text,
      products: facts.catalog ?? '',
    },
    conditions: conditionsOf(platform, facts, sheets.given),
    choices: facts.content.ruleChoices,
    live: {
      business_info: factLines(platform, facts.content) || nothingWritten,
      hours: openingText(live.hours, facts),
      exchange_rate: facts.bsPerUsd ? fill(live.exchange_rate.texts.set, { bs_per_usd: facts.bsPerUsd }) : '',
      delivery: deliveryText(live.delivery, facts.delivery, facts.bsPerUsd),
      payment_methods: paymentText(live.payment_methods, facts.paymentMethods),
      orders: ordersText(live.orders, facts.orders),
    },
    documents: sheetLines(sheets),
    areas: areaLines(platform, facts.content),
  })
}

function conditionsOf(platform: Platform, facts: PromptFacts, sheets: AgentSheets['given']): Set<RuleCondition> {
  const conditions = new Set<RuleCondition>([facts.firstReply ? 'first_reply' : 'not_first_reply'])
  const handedOff = handedOffAreas(platform, facts.content)
  // Selling is a person's: the agent has no catalog and takes no orders (sales-agent.ts gives it no such tools).
  if (handedOff.has('sales')) conditions.add('orders_off')
  else conditions.add('products_on').add('orders_on')
  if (handedOff.size) conditions.add('areas_handed_off')
  if (sheets !== 'none') conditions.add('has_documents').add(sheets === 'whole' ? 'documents_inline' : 'documents_listed')
  conditions.add(platform.settings.business_types.without_general_advice.includes(facts.content.businessType ?? '') ? 'advice_off' : 'advice_on')
  if (facts.followUp) conditions.add('order_in_progress')
  if (facts.catalog) conditions.add('catalog_found')
  if (facts.catalogUnavailable) conditions.add('catalog_down')
  return conditions
}

function openingText({ texts }: LiveData['hours'], facts: PromptFacts): string {
  const hours = hoursText(facts.hours)
  return hours ? fill(facts.openNow ? texts.open_now : texts.closed_now, { hours }) : ''
}

/** What the agent may say about delivery; a person answers when the company never set it. */
export function deliveryText({ texts, fragments }: LiveData['delivery'], delivery: DeliveryView | undefined, bsPerUsd: string | null): string {
  if (!delivery?.configured) return texts.not_set
  if (!delivery.enabled) return texts.off
  const price = (cents: number) => {
    const usd = cents / 100
    return `$${usd.toFixed(2)}${bsPerUsd ? ` (${(usd * Number(bsPerUsd)).toFixed(2)} Bs)` : ''}`
  }
  // Per piece: the price repeats for every piece (3 jugs pay it 3 times); quote_order adds it up.
  const perPiece = delivery.charge === 'per_piece'
  const charged = perPiece ? fragments.charged_per_piece : fragments.charged_per_order
  if (delivery.mode === 'flat') return fill(perPiece ? texts.flat_per_piece : texts.flat_per_order, { price: price(delivery.flatPriceCents), charged })
  if (!delivery.zones.length) return texts.zones_empty
  return fill(texts.zones, { zones: delivery.zones.map((z) => `${z.name} ${price(z.priceCents)}`).join('; '), charged })
}

const UNIT: Record<SaleUnit, string> = {
  unit: 'unidad',
  pair: 'par',
  dozen: 'docena',
  box: 'caja',
  pack: 'paquete',
  roll: 'rollo',
  kg: 'kilo',
  g: 'gramo',
  m: 'metro',
  m2: 'metro cuadrado',
  l: 'litro',
  hour: 'hora',
  service: 'servicio',
  session: 'sesión',
}

/** "por kilo": what one price refers to. */
export const unitText = (unit: SaleUnit) => `por ${UNIT[unit]}`

/** The payment methods the agent may offer, by name; their data is never in the prompt. */
export function paymentText({ texts, fragments }: LiveData['payment_methods'], methods: PaymentMethodView[] | undefined): string {
  if (!methods?.length) return texts.none
  const named = methods.map((m) => fill(fragments.method, { name: m.name, currency: fragments[m.currency] }))
  return named.length === 1 ? fill(texts.one, { method: named[0]! }) : fill(texts.several, { methods: named.join('; ') })
}
