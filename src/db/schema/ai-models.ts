import { sql } from 'drizzle-orm'
import { boolean, check, date, integer, pgTable, smallint, text, uuid } from 'drizzle-orm/pg-core'
import { users } from './access.ts'
import { oneOf, timestamptz } from './columns.ts'

/** Why a model did not answer, as the console says it (no provider text: it may carry account data). */
export const AI_FAILURES = ['no_credit', 'limit', 'bad_key', 'slow', 'down', 'other'] as const
export type AiFailure = (typeof AI_FAILURES)[number]

/**
 * Which models answer the customers of every company, and in what order (console → Ajustes →
 * Inteligencia artificial, mockup web-66). No rows until the console saves for the first time:
 * meanwhile AGENT_MODEL and AGENT_BACKUP_MODELS decide. The keys never live here.
 */
export const aiModelChoices = pgTable(
  'ai_model_choices',
  {
    // The name of modules/agent/agent-models.ts.
    name: text('name').primaryKey(),
    position: smallint('position').notNull(),
    enabled: boolean('enabled').notNull(),
    // Who turned it on or off last; null while nobody changed what the server started with.
    switchedBy: uuid('switched_by').references(() => users.id),
    switchedAt: timestamptz('switched_at'),
  },
  (t) => [
    check('ai_model_choices_position_check', sql`${t.position} >= 0`),
    check('ai_model_choices_switched_check', sql`(${t.switchedBy} is null) = (${t.switchedAt} is null)`),
  ],
)

/** How each model has been doing: its last answer, its last failure and what it answered that day. */
export const aiModelHealth = pgTable(
  'ai_model_health',
  {
    name: text('name').primaryKey(),
    lastAnswerAt: timestamptz('last_answer_at'),
    lastFailureAt: timestamptz('last_failure_at'),
    lastFailure: text('last_failure', { enum: AI_FAILURES }),
    // Customer messages answered on `answers_on` (Caracas' day); an older day means none today.
    answersOn: date('answers_on', { mode: 'string' }),
    answers: integer('answers').notNull().default(0),
  },
  (t) => [
    check('ai_model_health_failure_check', oneOf(t.lastFailure, AI_FAILURES)),
    check('ai_model_health_failure_date_check', sql`(${t.lastFailure} is null) = (${t.lastFailureAt} is null)`),
    check('ai_model_health_answers_check', sql`${t.answers} >= 0`),
  ],
)
