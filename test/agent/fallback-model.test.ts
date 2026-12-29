// Several models as one: who answers when the first fails, and what each may no longer repeat.

import { describe, expect, it } from 'vitest'
import { agentTools, type AgentIntent } from '../../src/modules/agent/agent-tools.ts'
import { type ChatModel, type ChatRequest, ModelBusyError, ModelRefusedError } from '../../src/modules/agent/chat-model.ts'
import { FallbackModel } from '../../src/modules/agent/fallback-model.ts'
import { failureReason, modelLimits } from '../../src/modules/agent/model-call.ts'
import type { OrderQuote } from '../../src/modules/orders/order-quote.ts'
import { platform } from '../helpers/platform.ts'

const usage = { inputTokens: 1, outputTokens: 1 }
const request: ChatRequest = { system: '', history: [{ from: 'customer', text: 'Hola' }], tools: [] }
const asked: string[] = []
const named = (name: string, reply: ChatModel['reply']) => ({ name, model: { reply: (r: ChatRequest) => (asked.push(name), reply(r)) } })
const answers = (name: string) => named(name, () => Promise.resolve({ text: name, usage }))
const fails = (name: string) => named(name, () => Promise.reject(new Error('402 no credit')))

describe('FallbackModel', () => {
  it('only the first one works while it answers', async () => {
    asked.length = 0
    expect(await new FallbackModel([answers('a'), answers('b')]).reply(request)).toEqual({ text: 'a', usage })
    expect(asked).toEqual(['a'])
  })

  it('the next one answers when it fails, and says which failed', async () => {
    const reply = await new FallbackModel([fails('a'), fails('b'), answers('c')]).reply(request)
    expect(reply).toMatchObject({ text: 'c', failedBefore: [{ name: 'a', error: new Error('402 no credit') }, { name: 'b' }] })
  })

  it('fails only when every one did, naming them', async () => {
    await expect(new FallbackModel([fails('a'), fails('b')]).reply(request)).rejects.toThrow('a (402 no credit); b (402 no credit)')
  })

  it('an order the first one saved before failing is not saved again by the next', async () => {
    const intent: AgentIntent = { handoff: null, placed: null }
    const saved = { code: 'X1', quote: { request: { fulfillment: 'pickup' }, lines: [], subtotalCents: 1200, deliveryCents: 0, bsPerUsd: null, paymentMethod: null } as unknown as OrderQuote }
    intent.placed = saved
    const place = () => Promise.reject(new Error('saved twice'))
    const catalog = { bsPerUsd: null, search: () => Promise.reject(new Error('not needed')) } as never
    const tools = agentTools(platform.actions, intent, { catalog, desk: { terms: { delivery: null as never, paymentMethods: [] }, place }, sheets: { given: 'none', documents: [] } as never })
    const placing = named('b', async () => ({ text: JSON.stringify(await tools.find((t) => t.name === 'place_order')!.run({ customerConfirmed: true })), usage }))
    expect((await new FallbackModel([fails('a'), placing]).reply(request)).text).toContain('"saved":true')
    expect(intent.placed).toBe(saved)
  })
})

it('a model with a backup behind it gives up sooner', () => {
  expect(modelLimits(platform, { hasBackup: true }).timeoutMs).toBeLessThan(modelLimits(platform).timeoutMs)
})

describe('failureReason: what the console says went wrong', () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  it.each<[string, unknown]>([
    ['no_credit', new ModelRefusedError('deepseek 402: requires more credits', 402)],
    ['bad_key', new ModelRefusedError('deepseek 401: No auth', 401)],
    ['bad_key', new ModelRefusedError('Gemini 400: API key not valid', 400)],
    ['limit', new ModelBusyError('429 quota', null, 429)],
    ['down', new ModelBusyError('503 overloaded', null, 503)],
    ['down', new TypeError('fetch failed')],
    ['slow', timeout],
    ['other', new ModelRefusedError('Gemini 400: bad schema', 400)],
    ['other', new Error('kept calling tools')],
  ])('%s', (reason, error) => expect(failureReason(error)).toBe(reason))
})
