import { sql } from 'drizzle-orm'
import { boolean, check, date, index, integer, jsonb, pgTable, primaryKey, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { createdAtColumn, oneOf, tenantIdColumn, timestamptz, uuidIdColumn } from './columns.ts'
import { AGENT_AREAS, AGENT_SCHEDULES, AGENT_TONES, type AgentArea, type AreaMode, DEFAULT_HUMAN_PAUSE_MINUTES, HUMAN_PAUSE_MINUTES } from './enums.ts'
import { tenants } from './tenancy.ts'

// The sales agent: it answers customers by itself while its company keeps it on. It only ever
// reads that conversation and the company's public data (catalog, rate, hours, business info).

/** One row per company; created on first save. Off until an admin turns it on. */
export const agentSettings = pgTable(
  'agent_settings',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id),
    enabled: boolean('enabled').notNull().default(false),
    // The name it introduces itself with ("Soy Ana, de Repuestos Ávila").
    assistantName: text('assistant_name').notNull().default('Asistente'),
    tone: text('tone', { enum: AGENT_TONES }).notNull().default('friendly'),
    schedule: text('schedule', { enum: AGENT_SCHEDULES }).notNull().default('always'),
    // Before the information sheets, everything the company let the agent tell went here. Migration
    // 0088 copied it to a sheet; it is kept, unread by the agent, so the previous version can come back.
    businessInfo: text('business_info').notNull().default(''),
    // After someone of the company writes in a conversation (panel or the owner's phone), the agent
    // leaves it to them this many minutes from their last message.
    humanPauseMinutes: integer('human_pause_minutes').notNull().default(DEFAULT_HUMAN_PAUSE_MINUTES),
    // Only what the company chose; what is missing takes the default of knowledge/platform. The API
    // checks every key and value against those files.
    areaModes: jsonb('area_modes').$type<Partial<Record<AgentArea, AreaMode>>>().notNull().default(sql`'{}'::jsonb`),
    ruleChoices: jsonb('rule_choices').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    facts: jsonb('facts').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('agent_settings_choices_check', sql`jsonb_typeof(${t.areaModes}) = 'object' and jsonb_typeof(${t.ruleChoices}) = 'object' and jsonb_typeof(${t.facts}) = 'object'`),
    check('agent_settings_tone_check', oneOf(t.tone, AGENT_TONES)),
    check('agent_settings_schedule_check', oneOf(t.schedule, AGENT_SCHEDULES)),
    check('agent_settings_assistant_name_check', sql`length(${t.assistantName}) between 1 and 40`),
    check('agent_settings_business_info_check', sql`length(${t.businessInfo}) <= 4000`),
    check('agent_settings_human_pause_minutes_check', sql`${t.humanPauseMinutes} in (${sql.raw(HUMAN_PAUSE_MINUTES.join(', '))})`),
  ],
)

/** A company's information sheets: what the agent may tell anyone, one per topic. */
export const agentDocuments = pgTable(
  'agent_documents',
  {
    id: uuidIdColumn(),
    tenantId: tenantIdColumn().references(() => tenants.id),
    area: text('area', { enum: AGENT_AREAS }).notNull(),
    title: text('title').notNull(),
    // One sentence: how the agent knows when to open it.
    summary: text('summary').notNull(),
    body: text('body').notNull(),
    // Off: kept, but the agent does not tell it.
    active: boolean('active').notNull().default(true),
    // The suggested sheet it fills (knowledge/business-types), and the answers that wrote it; null
    // answers when the company wrote the text itself.
    templateId: text('template_id'),
    answers: jsonb('answers').$type<Record<string, string>>(),
    createdAt: createdAtColumn(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('agent_documents_tenant_idx').on(t.tenantId, t.createdAt),
    // Each suggestion is filled once per company.
    uniqueIndex('agent_documents_tenant_template_key').on(t.tenantId, t.templateId),
    check('agent_documents_area_check', oneOf(t.area, AGENT_AREAS)),
    check('agent_documents_title_check', sql`length(trim(${t.title})) between 1 and 80`),
    check('agent_documents_summary_check', sql`length(trim(${t.summary})) between 1 and 200`),
    check('agent_documents_body_check', sql`length(trim(${t.body})) between 1 and 4000`),
    check('agent_documents_answers_check', sql`${t.answers} is null or (jsonb_typeof(${t.answers}) = 'object' and ${t.templateId} is not null)`),
  ],
)

/** What the agent spent, per company and month: the monthly cap and the console read it. */
export const agentUsage = pgTable(
  'agent_usage',
  {
    tenantId: tenantIdColumn().references(() => tenants.id),
    // First day of the month, in UTC.
    month: date('month', { mode: 'string' }).notNull(),
    replies: integer('replies').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
  },
  (t) => [
    primaryKey({ name: 'agent_usage_pkey', columns: [t.tenantId, t.month] }),
    check('agent_usage_counts_check', sql`${t.replies} >= 0 and ${t.inputTokens} >= 0 and ${t.outputTokens} >= 0`),
  ],
)
