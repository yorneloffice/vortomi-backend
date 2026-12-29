import type { HandoffReason } from '../../db/schema/enums.ts'
import { type AgentSheets, sheetId } from '../knowledge/company-content.ts'
import { fill } from '../knowledge/placeholders.ts'
import type { Actions } from '../knowledge/platform.schema.ts'
import { type OrderQuote, type OrderRequest, type OrderTerms, lineCents, orderRequest, quoteOrder } from '../orders/order-quote.ts'
import { amountText } from '../payment-methods/payment-message.ts'
import type { AgentCatalog } from './agent-catalog.ts'
import type { AgentTool } from './chat-model.ts'

/** What the agent asked for while answering, applied once its answer is stored. */
export interface AgentIntent {
  handoff: HandoffReason | null
  /** The order saved in this answer: its payment data goes to the customer right after it. */
  placed: { code: string; quote: OrderQuote } | null
}

/** Where the agent's orders go: the company's delivery and payment settings, and saving a confirmed order. */
export interface OrderDesk {
  terms: OrderTerms
  place(quote: OrderQuote): Promise<{ code: string }>
}

/** Only the reasons the model may give; the rest are the system's own (orders, errors, limits). */
const MODEL_REASONS = ['customer_asked', 'purchase', 'agent_unsure'] as const satisfies readonly HandoffReason[]

/** The order as the model describes it; prices are never part of it. */
const orderProperties = ({ parameters: said }: Actions['quote_order'], terms: OrderTerms) => ({
  customerName: { type: 'string', description: said.customer_name },
  items: {
    type: 'array',
    description: said.items,
    items: {
      type: 'object',
      properties: { product: { type: 'string' }, quantity: { type: 'number', description: said.quantity } },
      required: ['product', 'quantity'],
    },
  },
  fulfillment: { type: 'string', enum: ['pickup', 'delivery'] },
  zone: { type: 'string', description: said.zone },
  address: { type: 'string', description: said.address },
  paymentMethod: terms.paymentMethods.length
    ? { type: 'string', enum: terms.paymentMethods.map((m) => m.name), description: said.payment_method }
    : { type: 'string', description: said.payment_method_not_listed },
  notes: { type: 'string' },
})

const usd = (cents: number) => (cents / 100).toFixed(2)
const bs = (cents: number, rate: string | null) => (rate ? ((cents / 100) * Number(rate)).toFixed(2) : undefined)

/** The summary the model shows the customer: every line, delivery and total, in $ and Bs. */
function summary({ results }: Actions['quote_order'], quote: OrderQuote) {
  const rate = quote.bsPerUsd
  const known = quote.deliveryCents ?? 0
  return {
    lines: quote.lines.map((l) => ({ product: l.name, quantity: l.quantity, unit: l.saleUnit, unitUsd: usd(l.unitPriceCents), unitBs: bs(l.unitPriceCents, rate), lineUsd: usd(lineCents(l)), lineBs: bs(lineCents(l), rate) })),
    delivery:
      quote.request.fulfillment === 'pickup'
        ? results.pickup
        : quote.deliveryCents === null
          ? results.delivery_cost_unknown
          : { usd: usd(quote.deliveryCents), bs: bs(quote.deliveryCents, rate), ...(quote.deliveryPieces ? { charged: `${quote.deliveryPieces} × ${usd(quote.deliveryCents / quote.deliveryPieces)}, per piece` } : {}) },
    totalUsd: usd(quote.subtotalCents + known),
    totalBs: bs(quote.subtotalCents + known, rate),
    ...(quote.paymentMethod
      ? { paymentMethod: quote.paymentMethod.name, amountToPay: amountText(quote.subtotalCents + known, quote.paymentMethod.currency, rate, quote.paymentMethod.type === 'binance') }
      : {}),
    ...(quote.deliveryCents === null && quote.request.fulfillment === 'delivery' ? { note: results.total_without_delivery } : {}),
  }
}

/** The model's arguments as an order request, or what is wrong with them. */
function readOrder({ results }: Actions['quote_order'], args: Record<string, unknown>): OrderRequest {
  const parsed = orderRequest.safeParse(args)
  if (!parsed.success) throw new Error(fill(results.incomplete, { missing: parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', ') }))
  return parsed.data
}

/** Reasons that only exist in some answers. */
export interface HandOffCases {
  /** The company's own product system cannot be read right now. */
  catalogDown?: boolean
  /** The company attends at least one area itself. */
  areasHandedOff?: boolean
}

/** Passing the chat to a person: the agent's only tool while an order of the customer is in progress. */
export function handOffTool(action: Actions['hand_off_to_person'], intent: AgentIntent, { catalogDown = false, areasHandedOff = false }: HandOffCases = {}): AgentTool {
  const reasons: readonly HandoffReason[] = [...MODEL_REASONS, ...(areasHandedOff ? (['topic_for_team'] as const) : []), ...(catalogDown ? (['catalog_unavailable'] as const) : [])]
  return {
    name: action.name,
    description: [action.ai_description, ...(areasHandedOff ? [action.ai_description_when_areas_handed_off] : []), ...(catalogDown ? [action.ai_description_when_catalog_down] : [])].join(' '),
    parameters: { type: 'object', properties: { reason: { type: 'string', enum: [...reasons] } }, required: ['reason'] },
    run: (args) => {
      const reason = args['reason']
      intent.handoff = reasons.find((r) => r === reason) ?? 'agent_unsure'
      return Promise.resolve({ done: true, tellTheCustomer: action.results.done })
    },
  }
}

/** Opening one of the sheets listed in the instructions. */
function readDocumentTool(action: Actions['read_document'], { documents }: AgentSheets): AgentTool {
  return {
    name: action.name,
    description: action.ai_description,
    parameters: {
      type: 'object',
      properties: { document: { type: 'string', enum: documents.map((_, i) => sheetId(i)), description: action.parameters.document } },
      required: ['document'],
    },
    run: (args) => {
      const sheet = documents.find((_, i) => sheetId(i) === args['document'])
      return sheet ? Promise.resolve({ title: sheet.title, text: sheet.body }) : Promise.reject(new Error(action.results.not_found))
    },
  }
}

/** What one company's agent has for this answer. */
export interface AgentToolbox extends HandOffCases {
  /** Null when a person of the company attends the sales: the agent neither looks products up nor takes orders. */
  catalog: AgentCatalog | null
  desk: OrderDesk | null
  sheets: AgentSheets
}

/**
 * The agent's tools for one company. They read only that company's catalog (its inventory or its
 * own system) and sheets; the only things they write are a confirmed order and the intent to pass
 * the chat to a person. Prices always come from the catalog, never from the model. What the model
 * reads about each one is the platform's (knowledge/platform/actions.json); what each one does is here.
 */
export function agentTools(actions: Actions, intent: AgentIntent, { catalog, desk, sheets, ...cases }: AgentToolbox): AgentTool[] {
  const { search_products: search, quote_order: quoting, place_order: placing } = actions
  const tools: AgentTool[] = [handOffTool(actions.hand_off_to_person, intent, cases)]
  if (sheets.given === 'listed') tools.push(readDocumentTool(actions.read_document, sheets))
  if (!catalog) return tools

  tools.unshift({
    name: search.name,
    description: search.ai_description,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: search.parameters.query } },
      required: ['query'],
    },
    run: async (args) => {
      const found = await catalog.search(typeof args['query'] === 'string' ? args['query'] : '')
      // Searching while the system cannot be read means they asked about products: a person takes it.
      if (found.unavailable) intent.handoff = 'catalog_unavailable'
      return found
    },
  })
  if (!desk) return tools

  tools.push(
    {
      name: quoting.name,
      description: quoting.ai_description,
      parameters: { type: 'object', properties: orderProperties(quoting, desk.terms), required: ['customerName', 'items', 'fulfillment'] },
      run: async (args) => summary(quoting, await quoteOrder(readOrder(quoting, args), catalog, desk.terms)),
    },
    {
      name: placing.name,
      description: placing.ai_description,
      parameters: {
        type: 'object',
        properties: { ...orderProperties(quoting, desk.terms), customerConfirmed: { type: 'boolean', description: placing.parameters.customer_confirmed } },
        required: ['customerName', 'items', 'fulfillment', 'customerConfirmed'],
      },
      run: async (args) => {
        if (args['customerConfirmed'] !== true) throw new Error(placing.results.not_confirmed)
        // Asked twice in one answer (a model that repeats itself, or a backup starting over): the saved one stands.
        const quote = intent.placed?.quote ?? (await quoteOrder(readOrder(quoting, args), catalog, desk.terms))
        intent.placed ??= { ...(await desk.place(quote)), quote }
        intent.handoff = 'order_placed'
        // The code stays internal: customers are never given it.
        return {
          saved: true,
          ...summary(quoting, quote),
          tellTheCustomer: quote.paymentMethod ? placing.results.saved_with_method : placing.results.saved_without_method,
        }
      },
    },
  )
  return tools
}
