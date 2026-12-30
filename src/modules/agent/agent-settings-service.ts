import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { AGENT_AREAS, AGENT_SCHEDULES, AGENT_TONES, AREA_MODES, type AgentArea, type AreaMode, DEFAULT_HUMAN_PAUSE_MINUTES, HUMAN_PAUSE_MINUTES, type HumanPauseMinutes } from '../../db/schema/enums.ts'
import { agentSettings, agentUsage, tenants } from '../../db/schema/index.ts'
import type { MemberScope } from '../access/member-scope.ts'
import type { SuggestedSheet } from '../knowledge/business-types.ts'
import { modeOf } from '../knowledge/company-content.ts'
import type { Knowledge } from '../knowledge/knowledge.ts'
import type { AgentDocumentService } from './agent-document-service.ts'
import { monthOf } from './agent-usage.ts'

/** What each form of «Ajustes → Agente» may save: closed lists taken from the knowledge folder. */
export function settingsInputs({ platform: { rules, areas, areaModes, settings } }: Knowledge) {
  const options = settings.company_options
  return {
    behaviour: z.object({
      enabled: z.boolean(),
      assistantName: z.string().trim().min(1).max(options.assistant_name.max_length),
      tone: z.enum(AGENT_TONES),
      schedule: z.enum(AGENT_SCHEDULES),
      // Only the listed choices (never to 1 hour); older panels that do not send it keep 30.
      humanPauseMinutes: z
        .number()
        .refine((m): m is HumanPauseMinutes => (HUMAN_PAUSE_MINUTES as readonly number[]).includes(m))
        .default(DEFAULT_HUMAN_PAUSE_MINUTES),
      // Left out, the company's choices stay as they were.
      ruleChoices: z.strictObject(Object.fromEntries(rules.company_rules.map((r) => [r.id, z.enum(r.options.map((o) => o.value)).optional()]))).default({}),
    }),
    areas: z.object({
      // Left out, an area stays as it was; a way of attending the agent cannot follow is refused.
      modes: z
        .partialRecord(z.enum(AGENT_AREAS), z.enum(AREA_MODES))
        .refine((modes) => areas.every(({ id, allowed_modes }) => !modes[id] || (allowed_modes.includes(modes[id]) && areaModes[modes[id]].active))),
    }),
    facts: z.object({
      facts: z.strictObject(Object.fromEntries(options.facts.map((f) => [f.key, z.string().trim().max(f.max_length).optional()]))),
    }),
  }
}
type Inputs = ReturnType<typeof settingsInputs>
export type BehaviourInput = z.output<Inputs['behaviour']>
export type AreasInput = z.output<Inputs['areas']>
export type FactsInput = z.output<Inputs['facts']>

/** A suggested sheet as the panel asks it. */
const suggestionView = ({ questions, ...sheet }: SuggestedSheet) => ({
  ...sheet,
  questions: questions.map(({ detail_of: detail, ...q }) => ({
    ...(q.kind === 'text' ? { id: q.id, kind: q.kind, label: q.label, hint: q.hint, placeholder: q.placeholder, maxLength: q.max_length, text: q.text } : q),
    ...(detail ? { detailOf: { id: detail.question, values: detail.values } } : {}),
  })),
})

/** A company's sales agent, as «Ajustes → Agente» shows and saves it. Admins only (the routes check it). */
export class AgentSettingsService {
  constructor(
    private readonly knowledge: Knowledge,
    private readonly documents: AgentDocumentService,
    private readonly modelReady: () => Promise<boolean>,
    private readonly monthlyCap: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async view(scope: MemberScope) {
    const { platform, suggested } = this.knowledge
    const { company_options: options, content } = platform.settings
    const [saved] = await scope.tx.select().from(agentSettings).where(eq(agentSettings.tenantId, scope.tenantId))
    const [company] = await scope.tx.select({ businessType: tenants.businessType }).from(tenants).where(eq(tenants.id, scope.tenantId))
    const [usage] = await scope.tx
      .select({ replies: agentUsage.replies })
      .from(agentUsage)
      .where(and(eq(agentUsage.tenantId, scope.tenantId), eq(agentUsage.month, monthOf(this.now()))))
    return {
      enabled: saved?.enabled ?? false,
      assistantName: saved?.assistantName ?? options.assistant_name.default,
      tone: saved?.tone ?? options.tone.default,
      schedule: saved?.schedule ?? options.schedule.default,
      /** Minutes the agent waits after someone of the company writes in a conversation. */
      humanPauseMinutes: saved?.humanPauseMinutes ?? options.human_pause_minutes.default,
      /** Only for panels opened before the sheets existed; the agent no longer reads it. */
      businessInfo: saved?.businessInfo ?? '',
      /** False when the platform has no model on: the agent cannot answer anywhere. */
      modelReady: await this.modelReady(),
      /** This month's answers against the monthly cap. */
      usage: { replies: usage?.replies ?? 0, cap: this.monthlyCap },
      rules: platform.rules.company_rules.map((rule) => {
        const chosen = saved?.ruleChoices[rule.id]
        const values = rule.options.map(({ value, label }) => ({ value, label }))
        return { id: rule.id, label: rule.label, hint: rule.hint ?? null, options: values, choice: values.some((o) => o.value === chosen) ? chosen! : rule.default }
      }),
      areas: platform.areas.map(({ id, label, hint }) => ({ id, label, hint, mode: modeOf(platform, saved?.areaModes ?? {}, id) })),
      facts: options.facts.map(({ key, label, placeholder, max_length, shown, format }) => ({ key, label, placeholder, maxLength: max_length, shown, format, value: saved?.facts[key] ?? '' })),
      documents: await this.documents.list(scope),
      suggested: suggested.forType(company?.businessType ?? 'other').map(suggestionView),
      limits: { documents: content.max_documents, title: content.max_characters_per_title, summary: content.max_characters_per_summary, body: content.max_characters_per_document },
    }
  }

  async saveBehaviour(scope: MemberScope, { ruleChoices, ...input }: BehaviourInput) {
    await this.save(scope, input, { ruleChoices })
    return this.view(scope)
  }

  async saveAreas(scope: MemberScope, { modes }: AreasInput) {
    await this.save(scope, {}, { areaModes: modes })
    return this.view(scope)
  }

  async saveFacts(scope: MemberScope, { facts }: FactsInput) {
    await this.save(scope, {}, { facts })
    return this.view(scope)
  }

  /** Creates the row on the first save. The choices are merged: what a form does not send stays. */
  private async save(
    { tx, tenantId }: MemberScope,
    fields: Partial<Omit<BehaviourInput, 'ruleChoices'>>,
    merged: { ruleChoices?: Record<string, string | undefined>; areaModes?: Partial<Record<AgentArea, AreaMode | undefined>>; facts?: Record<string, string | undefined> },
  ): Promise<void> {
    await tx.insert(agentSettings).values({ tenantId }).onConflictDoNothing()
    const merge = (column: typeof agentSettings.facts | typeof agentSettings.areaModes | typeof agentSettings.ruleChoices, change: object | undefined) =>
      change ? sql`${column} || ${JSON.stringify(change)}::text::jsonb` : undefined
    await tx
      .update(agentSettings)
      .set({
        ...fields,
        ruleChoices: merge(agentSettings.ruleChoices, merged.ruleChoices),
        areaModes: merge(agentSettings.areaModes, merged.areaModes),
        facts: merge(agentSettings.facts, merged.facts),
        updatedAt: sql`now()`,
      })
      .where(eq(agentSettings.tenantId, tenantId))
  }
}
