import { fill } from './placeholders.ts'
import type { Platform } from './platform.ts'
import type { LiveSource, RuleCondition } from './platform.schema.ts'

/** What one answer puts into the platform's rules. */
export interface InstructionFacts {
  values: { assistant_name: string; company_name: string; tone: string; products?: string }
  /** The conditions that hold for this answer: rules with another `when` are left out. */
  conditions: ReadonlySet<RuleCondition>
  /** What the company chose in its adjustable rules, by rule id; the rest take our default. */
  choices: Readonly<Record<string, string>>
  /** The company's data of the moment, already written; an empty one is left out. */
  live: Readonly<Record<LiveSource['id'], string>>
  /** Its information sheets, whole or listed, one text each. */
  documents: readonly string[]
  /** Its areas and who attends each one; none when the agent attends them all. */
  areas: readonly string[]
}

/**
 * The agent's instructions for one answer: the platform's sections in their order, each with its
 * active rules and then the company's own content. A section with nothing to say does not appear.
 */
export function renderInstructions(platform: Platform, facts: InstructionFacts): string {
  const { intro, sections } = platform.rules
  const values: Record<string, string> = { ...facts.values }
  const parts = sections.flatMap((section) => {
    const content = { rules: [], live_data: liveLines(platform, facts), documents: facts.documents, areas: facts.areas }[section.source]
    const lines = [...ruleLines(platform, section.id, facts, values), ...content]
    if (!lines.length) return []
    return [[...(section.title ? [section.title] : []), ...lines.map((line) => (section.bullets ? `- ${line}` : line))].join('\n')]
  })
  return [fill(intro, values), ...parts].join('\n\n')
}

const byOrder = (a: { order: number }, b: { order: number }) => a.order - b.order

function liveLines(platform: Platform, { live }: InstructionFacts): string[] {
  return Object.values(platform.live)
    .sort(byOrder)
    .map((source) => live[source.id])
    .filter((line) => line !== '')
}

function ruleLines({ rules: file }: Platform, sectionId: string, { conditions, choices }: InstructionFacts, values: Record<string, string>): string[] {
  const adjusted = file.company_rules.map((rule) => {
    const chosen = rule.options.find((o) => o.value === choices[rule.id]) ?? rule.options.find((o) => o.value === rule.default)!
    return { ...rule, active: true, text: chosen.text }
  })
  return [...file.rules, ...adjusted]
    .filter((rule) => rule.section === sectionId && rule.active && (!rule.when || conditions.has(rule.when)))
    .sort(byOrder)
    .map((rule) => fill(rule.text, values))
}
