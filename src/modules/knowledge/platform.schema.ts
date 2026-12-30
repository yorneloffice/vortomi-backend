import { z } from 'zod'
import { AGENT_AREAS, AGENT_SCHEDULES, AGENT_TONES, AREA_MODES, HUMAN_PAUSE_MINUTES } from '../../db/schema/enums.ts'

// The shape of knowledge/platform/*.json: the agent's rules, actions, limits and fixed texts, the
// same for every company and changed only by us. Strict: a misspelt field is an error, not silence.

export const code = z.string().regex(/^[a-z][a-z0-9_]*$/, 'use lowercase letters, numbers and "_"')
export const text = z.string().trim().min(1, 'cannot be empty')
const count = z.number().int().positive()

/** An object with exactly these texts, so the code can name them and a missing one is caught on load. */
const texts = <K extends string>(...keys: K[]) => z.strictObject(Object.fromEntries(keys.map((key) => [key, text])) as Record<K, typeof text>)

const option = <V extends z.ZodType>(value: V) => z.strictObject({ value, label: text })

export const settingsFile = z.strictObject({
  model: z.strictObject({
    max_tool_rounds: count.max(10),
    max_output_tokens: count,
    timeout_seconds: count,
    retry_delays_seconds: z.array(z.number().min(0)).max(5),
    max_retry_after_seconds: count,
    with_backup: z.strictObject({ timeout_seconds: count, retry_delays_seconds: z.array(z.number().min(0)).max(5) }),
  }),
  conversation: z.strictObject({
    history_messages: count.max(100),
    wait_before_answer_seconds: z.number().min(0).max(60),
    ignore_messages_older_than_minutes: count,
  }),
  usage: z.strictObject({ monthly_replies_per_company: z.number().int().min(0) }),
  catalog: z.strictObject({
    whole_catalog_up_to_products: count,
    max_products_per_search: count,
    max_variants_per_product: count,
    min_word_length: count,
  }),
  content: z.strictObject({
    max_documents: count,
    // The database takes no longer ones.
    max_characters_per_title: count.max(80),
    max_characters_per_summary: count.max(200),
    max_characters_per_document: count.max(4000),
    /** Up to here, every sheet goes whole in the instructions; past it, the agent opens the one it needs. */
    whole_documents_up_to_characters: z.number().int().min(0),
  }),
  business_types: z.strictObject({ without_general_advice: z.array(code) }),
  company_options: z.strictObject({
    assistant_name: z.strictObject({ default: text, max_length: count }),
    tone: z.strictObject({ default: z.enum(AGENT_TONES), options: z.array(option(z.enum(AGENT_TONES)).extend({ text })) }),
    schedule: z.strictObject({ default: z.enum(AGENT_SCHEDULES), options: z.array(option(z.enum(AGENT_SCHEDULES))) }),
    human_pause_minutes: z.strictObject({ default: z.literal(HUMAN_PAUSE_MINUTES), options: z.array(option(z.literal(HUMAN_PAUSE_MINUTES))) }),
    // `shown`: always in the panel, or only once the company adds it from the list.
    // `format`: a handle is saved as "@name" even when the profile's link was pasted.
    facts: z.array(z.strictObject({ key: code, label: text, placeholder: text, max_length: count, shown: z.enum(['always', 'when_added']), format: z.enum(['text', 'handle']), text })),
  }),
})
export type SettingsFile = z.output<typeof settingsFile>

/** When a rule applies. The server decides each one; the file only names them. */
export const RULE_CONDITIONS = [
  'first_reply',
  'not_first_reply',
  'order_in_progress',
  'catalog_found',
  'catalog_down',
  'products_on',
  'orders_on',
  'orders_off',
  'has_documents',
  'documents_inline',
  'documents_listed',
  'areas_handed_off',
  'advice_on',
  'advice_off',
] as const
export type RuleCondition = (typeof RULE_CONDITIONS)[number]

const rulePlace = { id: code, section: code, order: z.number().int(), when: z.enum(RULE_CONDITIONS).optional() }

export const rulesFile = z.strictObject({
  intro: text,
  conditions: z.array(z.strictObject({ id: z.enum(RULE_CONDITIONS), meaning: text })),
  sections: z
    .array(
      z.strictObject({
        id: code,
        /** For us: the model never reads it. */
        name: text,
        source: z.enum(['rules', 'live_data', 'documents', 'areas']),
        /** The heading the model reads above the section, if it has one. */
        title: text.optional(),
        bullets: z.boolean().default(false),
      }),
    )
    .min(1),
  rules: z.array(z.strictObject({ ...rulePlace, active: z.boolean(), text })).min(1),
  /** The rules a company adjusts, always by picking one of our options. */
  company_rules: z.array(
    z.strictObject({ ...rulePlace, label: text, hint: text.optional(), default: code, options: z.array(option(code).extend({ text })).min(2) }),
  ),
})
export type RulesFile = z.output<typeof rulesFile>

const action = <N extends string, P extends z.ZodType, R extends z.ZodType>(name: N, parameters: P, results: R) =>
  z.strictObject({
    name: z.literal(name),
    label: text,
    /** False: written down, but the server cannot do it yet. */
    available: z.boolean(),
    required: z.boolean(),
    requires: z.array(code),
    ai_description: text,
    parameters,
    results,
  })

const searchProducts = action('search_products', texts('query'), texts('nothing_found', 'no_product_named', 'cannot_be_read', 'a_few_minutes_old', 'may_be_incomplete'))
const readDocument = action('read_document', texts('document'), texts('not_found'))
const quoteOrder = action(
  'quote_order',
  texts('customer_name', 'items', 'quantity', 'zone', 'address', 'payment_method', 'payment_method_not_listed'),
  texts('incomplete', 'pickup', 'delivery_cost_unknown', 'total_without_delivery'),
)
const placeOrder = action('place_order', texts('customer_confirmed'), texts('not_confirmed', 'saved_with_method', 'saved_without_method'))
const handOff = action('hand_off_to_person', z.strictObject({}), texts('done')).extend({ ai_description_when_catalog_down: text, ai_description_when_areas_handed_off: text })

export const actionsFile = z.strictObject({
  actions: z.array(z.discriminatedUnion('name', [searchProducts, readDocument, quoteOrder, placeOrder, handOff])),
})
export type ActionRow = z.output<typeof actionsFile>['actions'][number]
export type ActionName = ActionRow['name']
export type Actions = { [N in ActionName]: Extract<ActionRow, { name: N }> }

export const areasFile = z.strictObject({
  modes: z.array(z.strictObject({ value: z.enum(AREA_MODES), label: text, active: z.boolean(), text })),
  areas: z.array(
    z.strictObject({
      id: z.enum(AGENT_AREAS),
      order: z.number().int(),
      label: text,
      /** What the panel says under the label. */
      hint: text,
      ai_description: text,
      default_mode: z.enum(AREA_MODES),
      allowed_modes: z.array(z.enum(AREA_MODES)).min(1),
    }),
  ),
})
export type AreaRow = z.output<typeof areasFile>['areas'][number]
export type AreaModeRow = z.output<typeof areasFile>['modes'][number]

const source = <I extends string, T extends z.ZodType>(id: I, content: T) =>
  z.strictObject({ id: z.literal(id), order: z.number().int(), panel_section: text, texts: content })

const businessInfo = source('business_info', texts('not_set'))
const hours = source('hours', texts('open_now', 'closed_now'))
const exchangeRate = source('exchange_rate', texts('set'))
const delivery = source('delivery', texts('not_set', 'off', 'flat_per_order', 'flat_per_piece', 'zones_empty', 'zones')).extend({
  fragments: texts('charged_per_order', 'charged_per_piece'),
})
const paymentMethods = source('payment_methods', texts('none', 'one', 'several')).extend({ fragments: texts('method', 'VES', 'USD', 'EUR') })
const orders = source('orders', texts('list', 'line')).extend({
  fragments: texts('delivery', 'pickup', 'to_agree', 'not_detailed', 'awaiting_payment', 'payment_review', 'confirmed', 'done', 'cancelled'),
})

export const liveDataFile = z.strictObject({
  sources: z.array(z.discriminatedUnion('id', [businessInfo, hours, exchangeRate, delivery, paymentMethods, orders])),
})
export type LiveSource = z.output<typeof liveDataFile>['sources'][number]
export type LiveData = { [I in LiveSource['id']]: Extract<LiveSource, { id: I }> }

export const phrasesFile = z.strictObject({ phrases: z.array(z.strictObject({ group: code, key: code, text })) })

/** The fixed messages the server sends by itself: «group.key» of phrases.json. */
export const PHRASES = ['files.image', 'files.audio', 'files.document', 'files.video', 'files.while_closed', 'catalog.cannot_be_read'] as const
export type PhraseKey = (typeof PHRASES)[number]
