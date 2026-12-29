// Console → Ajustes → Inteligencia artificial (mockup web-66): which models answer and in what
// order, for every company. A change is in force from the next answer; keys are never shown.
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { aiModelChoices, aiModelHealth, platformActivity } from '../../src/db/schema/index.ts'
import { type ChatModel, type ChatRequest, ModelRefusedError } from '../../src/modules/agent/chat-model.ts'
import { type AiModelView, ModelRoster, type RosterOptions } from '../../src/modules/agent/model-roster.ts'
import { withTenant } from '../../src/modules/tenancy/tenant-scope.ts'
import { buildTestApp, silentLog } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { platform } from '../helpers/platform.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

const [DEEPSEEK, GEMMA, GEMINI] = ['deepseek-v4.1-flash', 'cloudflare-gemma-4-26b-a4b-it', 'gemini-3.5-flash-lite'] as const
const KEY = 'secret-key-that-never-leaves'
const request: ChatRequest = { system: '', history: [{ from: 'customer', text: 'Hola' }], tools: [] }

let t: TestDatabase
let app: FastifyInstance
let company: SeededTenant
let models: ModelRoster
const who = { yornel: '', laura: '' }
let now = new Date('2026-12-29T15:00:00Z')
/** The models that fail, and how. */
const broken = new Map<string, Error>()

const roster = (options: Partial<RosterOptions> = {}) =>
  new ModelRoster(t.db, {
    keys: { geminiKey: KEY, openRouterKey: KEY },
    initial: [GEMINI],
    platform,
    log: silentLog,
    now: () => now,
    create: ({ name }): ChatModel => ({
      reply: () => (broken.has(name) ? Promise.reject(broken.get(name)!) : Promise.resolve({ text: name, usage: { inputTokens: 1, outputTokens: 1 } })),
    }),
    ...options,
  })

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a: company } = await seedTwoTenants(t.db))
  who.yornel = await seedUser(t.db, 'Yornel', 'super_admin')
  who.laura = await seedUser(t.db, 'Laura')
  await seedMembership(t.db, company.tenantId, who.laura, { role: 'admin' })
  models = roster()
  app = await buildTestApp(t.db, { aiModels: models })
})
beforeEach(async () => {
  broken.clear()
  now = new Date('2026-12-29T15:00:00Z')
  await t.db.delete(aiModelChoices)
  await t.db.delete(aiModelHealth)
})
afterAll(async () => {
  await app.close()
  await t.close()
})

const call = async (method: 'GET' | 'PUT' | 'POST', path = '', payload?: object, userId = who.yornel, aal: 'aal1' | 'aal2' = 'aal2') =>
  app.inject({ method, url: `/api/platform/ai-models${path}`, headers: await bearer(userId, { aal }), ...(payload ? { payload } : {}) })
const save = (...list: [string, boolean][]) => call('PUT', '', { models: list.map(([name, enabled]) => ({ name, enabled })) })
const short = (list: AiModelView[]) => list.map((m) => `${m.name} ${m.enabled ? 'on' : 'off'}`)

describe('who reaches it', () => {
  it('only a super admin with the second factor; no company reads the tables', async () => {
    expect((await call('GET', '', undefined, who.laura)).json()).toEqual({ error: 'platform_admin_required' })
    expect((await call('PUT', '', { models: [] }, who.yornel, 'aal1')).json()).toEqual({ error: 'second_factor_required' })
    await expect(withTenant(t.db, company.tenantId, ({ tx }) => tx.select().from(aiModelChoices))).rejects.toThrow()
    await expect(withTenant(t.db, company.tenantId, ({ tx }) => tx.select().from(aiModelHealth))).rejects.toThrow()
  })
})

describe('the list', () => {
  it('until somebody saves, the server’s variables decide; keys are told apart, never shown', async () => {
    const answer = await call('GET')
    const { models: list } = answer.json<{ models: AiModelView[] }>()
    expect(short(list)).toEqual([`${GEMINI} on`, `${DEEPSEEK} off`, `${GEMMA} off`])
    expect(list.map((m) => [m.label, m.provider, m.hasKey])).toEqual([
      ['Gemini 3.5 Flash-Lite', 'Google', true],
      ['DeepSeek V4.1 Flash', 'OpenRouter', true],
      ['Gemma 4', 'Cloudflare', false],
    ])
    expect(answer.body).not.toContain(KEY)
  })

  it('a saved order is in force from the next answer, and says who switched what', async () => {
    expect((await models.reply(request)).text).toBe(GEMINI)
    const { models: list } = (await save([DEEPSEEK, true], [GEMINI, true], [GEMMA, false])).json<{ models: AiModelView[] }>()
    expect(short(list)).toEqual([`${DEEPSEEK} on`, `${GEMINI} on`, `${GEMMA} off`])
    expect(list.map((m) => m.switchedBy)).toEqual(['Yornel', null, null])
    expect((await models.reply(request)).text).toBe(DEEPSEEK)
    const [last] = (await t.db.select().from(platformActivity)).slice(-1)
    expect(last).toMatchObject({ action: 'ai_models.changed', actorUserId: who.yornel, tenantId: null })
  })

  it('refuses a model without its key and a list that is not the server’s', async () => {
    expect((await save([DEEPSEEK, true], [GEMINI, true], [GEMMA, true])).json()).toEqual({ error: 'ai_model_key_missing' })
    expect((await save([DEEPSEEK, true])).json()).toEqual({ error: 'ai_models_outdated' })
    expect((await save([DEEPSEEK, true], [DEEPSEEK, true], [GEMINI, true])).json()).toEqual({ error: 'ai_models_outdated' })
    expect((await save([DEEPSEEK, true], [GEMINI, true], ['other', false])).json()).toEqual({ error: 'ai_models_outdated' })
    expect(await t.db.select().from(aiModelChoices)).toEqual([])
  })

  it('all off: no model answers; one that lost its key does not either', async () => {
    await save([DEEPSEEK, false], [GEMINI, false], [GEMMA, false])
    expect(await models.ready()).toBe(false)
    await expect(models.reply(request)).rejects.toThrow('No model is on')
    await save([DEEPSEEK, true], [GEMINI, false], [GEMMA, false])
    expect(await models.ready()).toBe(true)
    expect(await roster({ keys: { geminiKey: KEY } }).ready()).toBe(false)
  })
})

describe('how each one is doing', () => {
  it('counts today’s answers and keeps the last failure with its reason', async () => {
    await save([DEEPSEEK, true], [GEMINI, true], [GEMMA, false])
    await models.reply(request)
    broken.set(DEEPSEEK, new ModelRefusedError('402: account 123 has no credits', 402))
    now = new Date('2026-12-29T15:05:00Z')
    expect(await models.reply(request)).toMatchObject({ text: GEMINI, failedBefore: [{ name: DEEPSEEK }] })
    await Promise.all([models.reply(request), models.reply(request)])
    const answer = await call('GET')
    const [deepseek, gemini] = answer.json<{ models: AiModelView[] }>().models
    expect(deepseek).toMatchObject({ answersToday: 1, lastAnswerAt: '2026-12-29T15:00:00.000Z', lastFailureAt: now.toISOString(), lastFailure: 'no_credit' })
    expect(gemini).toMatchObject({ answersToday: 3, lastFailure: null })
    expect(answer.body).not.toContain('account 123')
    // Midnight in Caracas (04:00 UTC) starts the count again.
    now = new Date('2026-12-30T04:01:00Z')
    expect((await models.view()).map((m) => m.answersToday)).toEqual([0, 0, 0])
    await models.reply(request)
    expect((await models.view())[1]!.answersToday).toBe(1)
  })

  it('when none answers, every failure is kept', async () => {
    await save([DEEPSEEK, true], [GEMINI, true], [GEMMA, false])
    broken.set(DEEPSEEK, new TypeError('fetch failed')).set(GEMINI, new Error('odd'))
    await expect(models.reply(request)).rejects.toThrow('No model could answer')
    expect((await models.view()).map((m) => m.lastFailure)).toEqual(['down', 'other', null])
  })
})

describe('«Probar»', () => {
  it('asks one that is off too, without counting it as an answer to a customer', async () => {
    expect((await call('POST', `/${DEEPSEEK}/test`)).json()).toMatchObject({ answer: DEEPSEEK, failure: null })
    expect((await models.view()).find((m) => m.name === DEEPSEEK)).toMatchObject({ enabled: false, answersToday: 0, lastAnswerAt: now })
  })

  it('a failure is an answer with its reason; without a key, or unknown, it is refused', async () => {
    broken.set(DEEPSEEK, new ModelRefusedError('401', 401))
    expect((await call('POST', `/${DEEPSEEK}/test`)).json()).toMatchObject({ answer: null, failure: 'bad_key' })
    expect((await call('POST', `/${GEMMA}/test`)).json()).toEqual({ error: 'ai_model_key_missing' })
    expect((await call('POST', '/other/test')).json()).toEqual({ error: 'ai_models_outdated' })
  })
})
