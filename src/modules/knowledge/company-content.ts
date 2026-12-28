import type { AgentArea, AreaMode } from '../../db/schema/enums.ts'
import { fill } from './placeholders.ts'
import type { Platform } from './platform.ts'

/** What one company wrote and chose for its agent, as it is stored: never mixed with another's. */
export interface CompanyContent {
  businessType: string | null
  /** Its short facts, by key (address, Instagram). */
  facts: Readonly<Record<string, string>>
  areaModes: Readonly<Partial<Record<AgentArea, AreaMode>>>
  /** Its choice in each adjustable rule, by rule id. */
  ruleChoices: Readonly<Record<string, string>>
  /** Its active information sheets, oldest first. */
  documents: readonly CompanyDocument[]
}

export interface CompanyDocument {
  area: AgentArea
  title: string
  summary: string
  body: string
}

/** Who attends an area: the company's choice while it can still be chosen, else our default. */
export function modeOf({ areas, areaModes }: Platform, chosen: CompanyContent['areaModes'], id: AgentArea): AreaMode {
  const area = areas.find((a) => a.id === id)!
  const mode = chosen[id]
  return mode && area.allowed_modes.includes(mode) && areaModes[mode].active ? mode : area.default_mode
}

/** The areas a person of the company attends: the agent passes those conversations on. */
export function handedOffAreas(platform: Platform, content: CompanyContent): ReadonlySet<AgentArea> {
  return new Set(platform.areas.filter((a) => modeOf(platform, content.areaModes, a.id) === 'hands_off').map((a) => a.id))
}

/** Every area and who attends it; nothing when the agent attends them all. */
export function areaLines(platform: Platform, content: CompanyContent): string[] {
  if (!handedOffAreas(platform, content).size) return []
  return platform.areas.map((a) => `- ${a.ai_description} → ${platform.areaModes[modeOf(platform, content.areaModes, a.id)].text}`)
}

export function factLines({ settings }: Platform, { facts }: CompanyContent): string {
  return settings.company_options.facts
    .filter(({ key }) => facts[key]?.trim())
    .map(({ key, text }) => fill(text, { value: facts[key]!.trim() }))
    .join(' ')
}

/** The sheets the agent has for its answers, and whether it reads them whole or opens the one it needs. */
export interface AgentSheets {
  given: 'none' | 'whole' | 'listed'
  documents: readonly CompanyDocument[]
}

/** Sheets about an area a person attends are left out: the agent does not answer about it. */
export function sheetsFor(platform: Platform, content: CompanyContent): AgentSheets {
  const handedOff = handedOffAreas(platform, content)
  const documents = content.documents.filter((d) => !handedOff.has(d.area))
  if (!documents.length) return { given: 'none', documents }
  const size = documents.reduce((total, d) => total + d.body.length, 0)
  return { given: size <= platform.settings.content.whole_documents_up_to_characters ? 'whole' : 'listed', documents }
}

/** How the agent names a sheet: its place in the list of this answer. */
export const sheetId = (index: number) => String(index + 1)

export function sheetLines({ given, documents }: AgentSheets): string[] {
  if (given === 'none') return []
  return documents.map((d, i) => (given === 'whole' ? `[${d.title}]\n${d.body}` : `- ${sheetId(i)}: ${d.title}. ${d.summary}`))
}
