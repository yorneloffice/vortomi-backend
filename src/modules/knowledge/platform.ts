import type { z } from 'zod'
import { AGENT_AREAS, AGENT_SCHEDULES, AGENT_TONES, AREA_MODES, type AreaMode, HANDOFF_REASONS, HUMAN_PAUSE_MINUTES } from '../../db/schema/enums.ts'
import { KnowledgeError, readKnowledgeFile } from './knowledge-error.ts'
import { placeholdersOf } from './placeholders.ts'
import {
  type ActionName,
  type Actions,
  type AreaModeRow,
  type AreaRow,
  type LiveData,
  type LiveSource,
  PHRASES,
  type PhraseKey,
  RULE_CONDITIONS,
  type RulesFile,
  type SettingsFile,
  actionsFile,
  areasFile,
  liveDataFile,
  phrasesFile,
  rulesFile,
  settingsFile,
} from './platform.schema.ts'

/**
 * What the agent is, for every company (knowledge/platform). Read once, when the server starts:
 * these files ship with the code. A company's own content is never here.
 */
export interface Platform {
  settings: SettingsFile
  rules: RulesFile
  actions: Actions
  /** The areas in their order, and what each way of attending one tells the model. */
  areas: readonly AreaRow[]
  areaModes: Readonly<Record<AreaMode, AreaModeRow>>
  live: LiveData
  phrases: Readonly<Record<PhraseKey, string>>
}

const ACTION_NAMES = ['search_products', 'read_document', 'quote_order', 'place_order', 'hand_off_to_person'] as const satisfies readonly ActionName[]
/** The actions the code can run today: a file may not announce another one as available, nor drop one. */
const RUNNABLE: ReadonlySet<string> = new Set<ActionName>(['search_products', 'read_document', 'quote_order', 'place_order', 'hand_off_to_person'])
/** The ways of attending an area the agent knows how to follow. */
const RUNNABLE_MODES: ReadonlySet<string> = new Set<AreaMode>(['answers', 'hands_off'])
const LIVE_IDS = ['business_info', 'hours', 'exchange_rate', 'delivery', 'payment_methods', 'orders'] as const satisfies readonly LiveSource['id'][]

/** The {placeholders} each kind of text may use: the server fills no others. */
const RULE_PLACEHOLDERS = ['assistant_name', 'company_name', 'tone']
const LIVE_PLACEHOLDERS: Record<string, readonly string[]> = {
  'hours.open_now': ['hours'],
  'hours.closed_now': ['hours'],
  'exchange_rate.set': ['bs_per_usd'],
  'delivery.flat_per_order': ['price', 'charged'],
  'delivery.flat_per_piece': ['price', 'charged'],
  'delivery.zones': ['zones', 'charged'],
  'payment_methods.one': ['method'],
  'payment_methods.several': ['methods'],
  'payment_methods.method': ['name', 'currency'],
  'orders.line': ['date', 'fulfillment', 'items', 'status'],
}

/** Reads and checks the platform's files; throws a KnowledgeError that names the file and the field. */
export function loadPlatform(knowledgeDir: string): Platform {
  const read = <S extends z.ZodType>(file: string, schema: S): z.output<S> => readKnowledgeFile(knowledgeDir, `platform/${file}`, schema)
  const settings = read('settings.json', settingsFile)
  const rules = read('rules.json', rulesFile)
  const actions = read('actions.json', actionsFile).actions
  const { areas, modes } = read('areas.json', areasFile)
  const live = read('live-data.json', liveDataFile).sources
  const phrases = read('phrases.json', phrasesFile).phrases

  checkSettings(settings)
  const byName = keyed('actions.json', actions, (a) => a.name, ACTION_NAMES) as Actions
  checkActions(byName)
  checkRules(rules)
  const areaModes = keyed('areas.json', modes, (m) => m.value, AREA_MODES)
  keyed('areas.json', areas, (a) => a.id, AGENT_AREAS)
  checkAreas(areas, areaModes)
  const byId = keyed('live-data.json', live, (s) => s.id, LIVE_IDS) as LiveData
  checkLiveData(live)
  const phraseRows = keyed('phrases.json', phrases, (p) => `${p.group}.${p.key}`, PHRASES)
  for (const [key, row] of Object.entries(phraseRows)) checkPlaceholders('phrases.json', key, row.text, [])
  return {
    settings,
    rules,
    actions: byName,
    areas: [...areas].sort((a, b) => a.order - b.order),
    areaModes,
    live: byId,
    phrases: Object.fromEntries(Object.entries(phraseRows).map(([key, row]) => [key, row.text])) as Record<PhraseKey, string>,
  }
}

const fail = (file: string, detail: string): never => {
  throw new KnowledgeError(`platform/${file}`, detail)
}

/** The rows by key: every key the code uses once, and no other. */
function keyed<T, K extends string>(file: string, rows: readonly T[], keyOf: (row: T) => string, keys: readonly K[]): Record<K, T> {
  const found = new Map<string, T>()
  for (const row of rows) {
    const key = keyOf(row)
    if (found.has(key)) fail(file, `"${key}" appears twice`)
    if (!(keys as readonly string[]).includes(key)) fail(file, `"${key}" is not used by the agent`)
    found.set(key, row)
  }
  for (const key of keys) if (!found.has(key)) fail(file, `"${key}" is missing`)
  return Object.fromEntries(found) as Record<K, T>
}

function checkPlaceholders(file: string, where: string, text: string, allowed: readonly string[]): void {
  const unknown = placeholdersOf(text).find((name) => !allowed.includes(name))
  if (unknown) fail(file, `"${where}" uses {${unknown}}, which the server does not fill there`)
}

/** Every closed list has exactly the choices a company can have saved. */
function checkSettings({ company_options: options }: SettingsFile): void {
  for (const fact of options.facts) checkPlaceholders('settings.json', fact.key, fact.text, ['value'])
  if (new Set(options.facts.map((f) => f.key)).size !== options.facts.length) fail('settings.json', 'a fact appears twice')
  const lists: [string, readonly { value: unknown }[], readonly unknown[]][] = [
    ['tone', options.tone.options, AGENT_TONES],
    ['schedule', options.schedule.options, AGENT_SCHEDULES],
    ['human_pause_minutes', options.human_pause_minutes.options, HUMAN_PAUSE_MINUTES],
  ]
  for (const [name, listed, expected] of lists) {
    const values = listed.map((o) => o.value)
    if (values.length !== expected.length || expected.some((v) => !values.includes(v))) fail('settings.json', `"${name}" must have each of: ${expected.join(', ')}`)
  }
}

function checkActions(actions: Actions): void {
  for (const action of Object.values(actions)) {
    if (action.available !== RUNNABLE.has(action.name)) fail('actions.json', `"${action.name}" ${action.available ? 'is not programmed yet: it cannot be available' : 'must be available'}`)
    const missing = action.requires.find((name) => !(name in actions))
    if (missing) fail('actions.json', `"${action.name}" requires "${missing}", which does not exist`)
  }
  checkPlaceholders('actions.json', 'quote_order.incomplete', actions.quote_order.results.incomplete, ['missing'])
}

function checkAreas(areas: readonly AreaRow[], modes: Record<AreaMode, AreaModeRow>): void {
  for (const mode of Object.values(modes)) if (mode.active !== RUNNABLE_MODES.has(mode.value)) fail('areas.json', `"${mode.value}" ${mode.active ? 'is not programmed yet: it cannot be active' : 'must be active'}`)
  for (const area of areas) {
    if (!area.allowed_modes.includes(area.default_mode) || !modes[area.default_mode].active) fail('areas.json', `the default of "${area.id}" cannot be chosen`)
  }
}

/** Words like an action's name ("quote_order"): one a rule mentions must exist. */
const NAME = /\b[a-z]+(?:_[a-z]+)+\b/g

function checkRules(file: RulesFile): void {
  const sections = new Map(file.sections.map((s) => [s.id, s]))
  if (sections.size !== file.sections.length) fail('rules.json', 'a section appears twice')
  const conditions = new Set(file.conditions.map((c) => c.id))
  for (const id of RULE_CONDITIONS) if (!conditions.has(id)) fail('rules.json', `the condition "${id}" is missing`)
  checkPlaceholders('rules.json', 'intro', file.intro, RULE_PLACEHOLDERS)

  const names = new Set<string>([...ACTION_NAMES, ...HANDOFF_REASONS])
  const ids = new Set<string>()
  const every = [...file.rules, ...file.company_rules.flatMap((rule) => rule.options.map((o) => ({ ...rule, id: rule.id, text: o.text })))]
  for (const rule of [...file.rules, ...file.company_rules]) {
    if (ids.has(rule.id)) fail('rules.json', `the rule "${rule.id}" appears twice`)
    ids.add(rule.id)
    if (!sections.has(rule.section)) fail('rules.json', `the rule "${rule.id}" uses the section "${rule.section}", which does not exist`)
  }
  for (const rule of file.company_rules) {
    if (!rule.options.some((o) => o.value === rule.default)) fail('rules.json', `the default of "${rule.id}" is not one of its options`)
  }
  for (const rule of every) {
    // The products found beforehand only exist under that condition.
    checkPlaceholders('rules.json', rule.id, rule.text, rule.when === 'catalog_found' ? [...RULE_PLACEHOLDERS, 'products'] : RULE_PLACEHOLDERS)
    const unknown = rule.text.replace(/\{[a-z_]+\}/g, '').match(NAME)?.find((name) => !names.has(name))
    if (unknown) fail('rules.json', `the rule "${rule.id}" names "${unknown}", which the agent does not have`)
  }
}

function checkLiveData(sources: readonly LiveSource[]): void {
  for (const source of sources) {
    const texts: Record<string, string> = { ...source.texts, ...('fragments' in source ? source.fragments : {}) }
    for (const [key, text] of Object.entries(texts)) checkPlaceholders('live-data.json', `${source.id}.${key}`, text, LIVE_PLACEHOLDERS[`${source.id}.${key}`] ?? [])
  }
}
