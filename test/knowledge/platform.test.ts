// The agent's knowledge folder: the real files load, and a mistake in any of them is refused with
// the file and the place, before any customer sees it.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { settingsInputs } from '../../src/modules/agent/agent-settings-service.ts'
import { type InstructionFacts, renderInstructions } from '../../src/modules/knowledge/instructions.ts'
import { fill } from '../../src/modules/knowledge/placeholders.ts'
import { loadKnowledge } from '../../src/modules/knowledge/knowledge.ts'
import { KNOWLEDGE_DIR, knowledge, platform } from '../helpers/platform.ts'

const copies: string[] = []
afterEach(() => {
  for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Loads a copy of the folder with one file changed. */
function loadWith(file: string, change: (text: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-'))
  copies.push(dir)
  cpSync(KNOWLEDGE_DIR, dir, { recursive: true })
  const before = readFileSync(join(dir, file), 'utf8')
  const after = change(before)
  expect(after).not.toBe(before)
  writeFileSync(join(dir, file), after)
  return () => loadKnowledge(dir)
}

const live = { business_info: 'Vendemos pan.', hours: '', exchange_rate: '', delivery: '', payment_methods: '', orders: '' }
const facts = (...conditions: string[]): InstructionFacts => ({
  values: { assistant_name: 'Ana', company_name: 'Panadería', tone: 'Warm.', products: '[]' },
  conditions: new Set(conditions) as InstructionFacts['conditions'],
  choices: {},
  live,
  documents: [],
  areas: [],
})

describe('loadKnowledge', () => {
  it('refuses a broken file, naming it', () => {
    expect(loadWith('platform/rules.json', (t) => t.slice(0, -5))).toThrow('knowledge/platform/rules.json: it is not valid JSON')
    expect(loadWith('platform/settings.json', (t) => t.replace('"history_messages": 20', '"history_messages": "20"'))).toThrow('platform/settings.json (conversation.history_messages)')
    expect(loadWith('platform/settings.json', (t) => t.replace('"max_products_per_search"', '"max_product"'))).toThrow('platform/settings.json (catalog')
  })

  it('refuses a rule the server could not fill or obey', () => {
    expect(loadWith('platform/rules.json', (t) => t.replace('{company_name}\\"', '{shop}\\"'))).toThrow('{shop}')
    expect(loadWith('platform/rules.json', (t) => t.replace('Then call quote_order', 'Then call price_order'))).toThrow('names "price_order"')
    expect(loadWith('platform/rules.json', (t) => t.replace('"section": "files"', '"section": "photos"'))).toThrow('the section "photos", which does not exist')
    expect(loadWith('platform/rules.json', (t) => t.replace('"id": "small_talk"', '"id": "when_to_greet"'))).toThrow('"when_to_greet" appears twice')
    expect(loadWith('platform/rules.json', (t) => t.replace('"default": "only_if_asked"', '"default": "maybe"'))).toThrow('the default of "own_name"')
  })

  it('refuses a missing text, an action the code cannot run and a choice companies could not save', () => {
    expect(loadWith('platform/phrases.json', (t) => t.replace('"key": "video"', '"key": "movie"'))).toThrow('"files.movie" is not used by the agent')
    expect(loadWith('platform/actions.json', (t) => t.replace('"available": true', '"available": false'))).toThrow('"search_products" must be available')
    expect(loadWith('platform/areas.json', (t) => t.replace('"active": false', '"active": true'))).toThrow('"answers_and_notifies" is not programmed yet')
    expect(loadWith('platform/live-data.json', (t) => t.replace('{bs_per_usd}', '{rate}'))).toThrow('"exchange_rate.set" uses {rate}')
    expect(loadWith('platform/settings.json', (t) => t.replace('{ "value": 5, "label": "5 minutos" },', ''))).toThrow('"human_pause_minutes" must have each of')
  })

  it('offers companies the same defaults and limits as the panel', () => {
    const { assistant_name: name, human_pause_minutes: pause } = platform.settings.company_options
    const input = { enabled: true, tone: 'friendly', schedule: 'always' }
    const { behaviour } = settingsInputs(knowledge)
    expect(behaviour.safeParse({ ...input, assistantName: 'a'.repeat(name.max_length) }).data?.humanPauseMinutes).toBe(pause.default)
    expect(behaviour.safeParse({ ...input, assistantName: 'a'.repeat(name.max_length + 1) }).success).toBe(false)
  })
})

describe('the suggested sheets of each business type', () => {
  const ids = (type: string) => knowledge.suggested.forType(type).map((s) => s.id)

  it('gives each type its own, and the general ones to the rest', () => {
    expect(ids('food')).toEqual(['custom-orders', 'allergens'])
    expect(ids('auto_parts')).toEqual(['finding-a-part', 'warranty', 'exchanges'])
    expect(ids('pharmacy')).toEqual(ids('other'))
    expect(knowledge.suggested.has('sizes')).toBe(true)
    expect(knowledge.suggested.has('prices')).toBe(false)
  })

  it('refuses a detail of an answer that does not exist and a sheet nobody wrote', () => {
    expect(loadWith('business-types/food.json', (t) => t.replace('"values": ["only", "both"]', '"values": ["always"]'))).toThrow('business-types/food.json: "custom-orders.lead_time"')
    expect(loadWith('business-types/other.json', (t) => t.replace('"about-us"', '"about-me"'))).toThrow('the common sheet "about-me" does not exist')
  })
})

describe('renderInstructions', () => {
  it('leaves out the rules whose condition does not hold', () => {
    const first = renderInstructions(platform, facts('first_reply', 'orders_on'))
    expect(first).toContain('te comunicas con Panadería')
    expect(first).toContain('call quote_order')
    expect(first).not.toContain('You already introduced yourself')
    const noOrders = renderInstructions(platform, facts('not_first_reply', 'orders_off'))
    expect(noOrders).toContain('You do not take orders in this business')
    expect(noOrders).not.toContain('quote_order')
  })

  it('says nothing of the sheets and areas the agent does not have yet', () => {
    const text = renderInstructions(platform, facts('first_reply'))
    expect(text).not.toContain('read_document')
    expect(text).not.toMatch(/\{[a-z_]+\}/)
  })

  it('never fills what a company or a customer wrote as if it were ours', () => {
    expect(fill('Hi {a}, {b}', { a: '{b} $&', b: 'x' })).toBe('Hi {b} $&, x')
  })
})
