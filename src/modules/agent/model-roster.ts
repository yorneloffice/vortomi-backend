import { asc, eq, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { type AiFailure, aiModelChoices, aiModelHealth, users } from '../../db/schema/index.ts'
import { dayIn } from '../../shared/time-zone.ts'
import type { Platform } from '../knowledge/platform.ts'
import { CONSOLE_MODELS, type ModelKeys, aboutModel, createChatModel, hasItsKey } from './agent-models.ts'
import type { ChatModel, ChatReply, ChatRequest } from './chat-model.ts'
import { FallbackModel, NoModelAnsweredError, type FailedModel } from './fallback-model.ts'
import { failureReason, modelLimits } from './model-call.ts'
import { type ProbeResult, probeModel } from './model-probe.ts'

/** «Hoy» in the console is Caracas' day, as in the rest of it. */
const ZONE = 'America/Caracas'

export const aiModelsInput = z.object({
  /** Every model of the list, first the one that answers first. */
  models: z.array(z.object({ name: z.string().min(1).max(80), enabled: z.boolean() })).min(1).max(20),
})
export type AiModelsInput = z.infer<typeof aiModelsInput>

/** One model as the console lists it. Whether it has its key, never the key. */
export interface AiModelView {
  name: string
  label: string
  provider: string
  enabled: boolean
  hasKey: boolean
  switchedAt: Date | null
  switchedBy: string | null
  lastAnswerAt: Date | null
  lastFailureAt: Date | null
  lastFailure: AiFailure | null
  answersToday: number
}

interface Choice {
  name: string
  enabled: boolean
  switchedAt: Date | null
  switchedBy: string | null
}

/** The list sent is not the server's one: a model is missing, repeated or unknown. */
export class AiModelListError extends Error {
  constructor() {
    super('The list of models does not match the server')
    this.name = 'AiModelListError'
  }
}

/** A model without its provider's key cannot be turned on nor tried. */
export class AiModelKeyMissingError extends Error {
  constructor(name: string) {
    super(`${name} has no key`)
    this.name = 'AiModelKeyMissingError'
  }
}

export interface RosterOptions {
  keys: ModelKeys
  /** AGENT_MODEL and AGENT_BACKUP_MODELS: what answers until the console chooses. */
  initial: readonly string[]
  platform: Platform
  log: Pick<FastifyBaseLogger, 'error'>
  now?: () => Date
  /** Builds a model by its name; only tests pass their own. */
  create?: typeof createChatModel
}

/**
 * The models the agent thinks with, as the console left them. It is one ChatModel for the agent:
 * each answer reads the choice again, so a change is in force from the next message without a
 * restart, and leaves noted which model answered and which failed.
 */
export class ModelRoster implements ChatModel {
  private readonly now: () => Date
  private readonly create: typeof createChatModel
  /** The models of the console, plus whatever the server's variables name. */
  private readonly names: readonly string[]

  constructor(
    private readonly db: Database,
    private readonly options: RosterOptions,
  ) {
    this.now = options.now ?? (() => new Date())
    this.create = options.create ?? createChatModel
    this.names = [...new Set([...options.initial, ...CONSOLE_MODELS])]
  }

  /** Whether some model can answer: when none can, the agent is off for every company. */
  async ready(): Promise<boolean> {
    return (await this.answering()).length > 0
  }

  async reply(request: ChatRequest): Promise<ChatReply> {
    const names = await this.answering()
    const chain = names.flatMap((name, i) => {
      const model = this.model(name, { hasBackup: i < names.length - 1 })
      return model ? [{ name, model }] : []
    })
    try {
      const reply = await new FallbackModel(chain).reply(request)
      const failed = reply.failedBefore ?? []
      await this.note(failed, chain[failed.length]!.name)
      return reply
    } catch (error) {
      if (error instanceof NoModelAnsweredError) await this.note(error.failed, null)
      throw error
    }
  }

  async view(): Promise<AiModelView[]> {
    const choices = await this.choices()
    const health = new Map((await this.db.select().from(aiModelHealth)).map((row) => [row.name, row]))
    const today = dayIn(this.now(), ZONE)
    return choices.map((choice) => {
      const seen = health.get(choice.name)
      return {
        ...choice,
        ...aboutModel(choice.name),
        hasKey: this.hasKey(choice.name),
        lastAnswerAt: seen?.lastAnswerAt ?? null,
        lastFailureAt: seen?.lastFailureAt ?? null,
        lastFailure: seen?.lastFailure ?? null,
        answersToday: seen?.answersOn === today ? seen.answers : 0,
      }
    })
  }

  /** Order and switches of every model at once; turning all of them off is allowed (the console asks first). */
  async save({ models }: AiModelsInput, userId: string): Promise<void> {
    const before = new Map((await this.choices()).map((choice) => [choice.name, choice]))
    if (models.length !== before.size || new Set(models.map((m) => m.name)).size !== before.size || models.some((m) => !before.has(m.name))) throw new AiModelListError()
    const keyless = models.find((m) => m.enabled && !this.hasKey(m.name))
    if (keyless) throw new AiModelKeyMissingError(keyless.name)

    const now = this.now()
    const rows = models.map(({ name, enabled }, position) => ({ name, enabled, position, ...(before.get(name)!.enabled === enabled ? {} : { switchedBy: userId, switchedAt: now }) }))
    await this.db.transaction(async (tx) => {
      // Always in the same order, so two people saving at once wait for each other instead of locking up.
      for (const { name, ...row } of rows.sort((a, b) => a.name.localeCompare(b.name))) {
        await tx.insert(aiModelChoices).values({ name, ...row }).onConflictDoUpdate({ target: aiModelChoices.name, set: row })
      }
    })
  }

  /** «Probar»: one invented question, on or off, without touching any customer. */
  async probe(name: string): Promise<ProbeResult> {
    if (!this.names.includes(name)) throw new AiModelListError()
    const model = this.model(name, { hasBackup: true, retries: false })
    if (!model || !this.hasKey(name)) throw new AiModelKeyMissingError(name)
    const result = await probeModel(model)
    await this.record(name, result.failure ? { failure: result.failure } : { counts: false })
    return result
  }

  private hasKey(name: string): boolean {
    return hasItsKey(name, this.options.keys)
  }

  private model(name: string, { hasBackup, retries = true }: { hasBackup: boolean; retries?: boolean }): ChatModel | null {
    const limits = modelLimits(this.options.platform, { hasBackup })
    return this.create({ name, ...this.options.keys }, retries ? limits : { ...limits, retryDelaysMs: [] })
  }

  /** The names that answer now, in order. */
  private async answering(): Promise<string[]> {
    return (await this.choices()).filter((choice) => choice.enabled && this.hasKey(choice.name)).map((choice) => choice.name)
  }

  /** Every model in order: as saved, or as the server's variables say while nobody saved. A model added later goes last, off. */
  private async choices(): Promise<Choice[]> {
    const saved = (
      await this.db
        .select({ name: aiModelChoices.name, enabled: aiModelChoices.enabled, switchedAt: aiModelChoices.switchedAt, switchedBy: users.name })
        .from(aiModelChoices)
        .leftJoin(users, eq(users.id, aiModelChoices.switchedBy))
        .orderBy(asc(aiModelChoices.position), asc(aiModelChoices.name))
    ).filter((row) => this.names.includes(row.name))
    const known = new Set(saved.map((row) => row.name))
    const rest = this.names
      .filter((name) => !known.has(name))
      .map((name) => ({ name, enabled: saved.length === 0 && this.options.initial.includes(name), switchedAt: null, switchedBy: null }))
    return [...saved, ...rest]
  }

  private async note(failed: readonly FailedModel[], answered: string | null): Promise<void> {
    for (const { name, error } of failed) await this.record(name, { failure: failureReason(error) })
    if (answered) await this.record(answered, { counts: true })
  }

  /** Never fails the answer it is about: the customer's reply matters more than this note. */
  private async record(name: string, what: { failure: AiFailure } | { counts: boolean }): Promise<void> {
    const now = this.now()
    const today = dayIn(now, ZONE)
    try {
      if ('failure' in what) {
        const row = { lastFailureAt: now, lastFailure: what.failure }
        await this.db.insert(aiModelHealth).values({ name, ...row }).onConflictDoUpdate({ target: aiModelHealth.name, set: row })
        return
      }
      const one = what.counts ? 1 : 0
      await this.db
        .insert(aiModelHealth)
        .values({ name, lastAnswerAt: now, answersOn: today, answers: one })
        .onConflictDoUpdate({
          target: aiModelHealth.name,
          set: {
            lastAnswerAt: now,
            answersOn: today,
            // Counted in the database: two answers at once are both counted.
            answers: sql`case when ${aiModelHealth.answersOn} = ${today}::date then ${aiModelHealth.answers} else 0 end + ${one}`,
          },
        })
    } catch (error) {
      this.options.log.error({ err: error, model: name }, 'Could not note how a model did')
    }
  }
}
