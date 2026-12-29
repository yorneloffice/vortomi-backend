// Models behind an OpenAI-style API (OpenRouter, Cloudflare): the tool loop, which failures are tried
// again, and what each provider is told. Fetch is a fake: no call leaves the test.
import { describe, expect, it } from 'vitest'
import { createChatModel } from '../../src/modules/agent/agent-models.ts'
import { type AgentTool, type ChatRequest, ModelBusyError } from '../../src/modules/agent/chat-model.ts'
import { GeminiModel } from '../../src/modules/agent/gemini-model.ts'
import { modelLimits } from '../../src/modules/agent/model-call.ts'
import { CompatibleModel } from '../../src/modules/agent/compatible-model.ts'
import { platform } from '../helpers/platform.ts'

interface SentBody {
  messages: { role: string; content: string | null; tool_call_id?: string }[]
  reasoning: unknown
}

// The real limits, without the waits.
const LIMITS = { ...modelLimits(platform), retryDelaysMs: [1, 1] }
const ENDPOINT = { url: 'https://models.test/chat', apiKey: 'key', model: 'qwen/test', extras: { reasoning: { effort: 'low' } } }
const usage = { prompt_tokens: 10, completion_tokens: 2 }
const says = (content: string) => () => Response.json({ choices: [{ message: { content } }], usage })
const calls = (name: string, args: string) => () =>
  Response.json({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: args } }] } }], usage })
const fails = (status: number) => () => Response.json({ error: { message: 'no' } }, { status })

function modelAnswering(...responses: (() => Response)[]) {
  const sent: SentBody[] = []
  const fetchFn = ((_url: string, init: { body: string }) => {
    const next = responses[sent.length]
    sent.push(JSON.parse(init.body) as SentBody)
    return next ? Promise.resolve(next()) : Promise.reject(new Error('no more answers'))
  }) as unknown as typeof fetch
  return { model: new CompatibleModel(ENDPOINT, LIMITS, fetchFn), sent }
}

const ask = (tools: AgentTool[] = [], history: ChatRequest['history'] = [{ from: 'customer', text: 'Hola' }]): ChatRequest => ({ system: 'Eres un vendedor.', history, tools })

describe('CompatibleModel', () => {
  it('sends what only that provider takes along with the conversation', async () => {
    const { model, sent } = modelAnswering(says(' Hola '))
    expect(await model.reply(ask())).toEqual({ text: 'Hola', usage: { inputTokens: 10, outputTokens: 2 } })
    expect(sent[0]!.reasoning).toEqual({ effort: 'low' })
  })

  it('starts with the customer and joins messages in a row', async () => {
    const { model, sent } = modelAnswering(says('Sí'))
    await model.reply(ask([], [{ from: 'business', text: 'Promo' }, { from: 'customer', text: 'Hola' }, { from: 'customer', text: '¿Hay pan?' }]))
    expect(sent[0]!.messages).toEqual([{ role: 'system', content: 'Eres un vendedor.' }, { role: 'user', content: 'Hola\n¿Hay pan?' }])
  })

  it('runs the tool it asks for, gives back the result and adds up the usage', async () => {
    const asked: unknown[] = []
    const tool: AgentTool = { name: 'search', description: '', parameters: {}, run: (args) => Promise.resolve({ found: asked.push(args) }) }
    const { model, sent } = modelAnswering(calls('search', '{"query":"pan"}'), says('Hay pan'))
    expect(await model.reply(ask([tool]))).toEqual({ text: 'Hay pan', usage: { inputTokens: 20, outputTokens: 4 } })
    expect(asked).toEqual([{ query: 'pan' }])
    expect(sent[1]!.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"found":1}' })
  })

  it('gives the model its reasoning back untouched while tools run', async () => {
    const details = [{ type: 'reasoning.text', text: 'Falta la zona', signature: null }]
    const thinking = () => Response.json({ choices: [{ message: { content: null, reasoning_details: details, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] } }], usage })
    const { model, sent } = modelAnswering(thinking, says('Listo'))
    await model.reply(ask())
    expect(sent[1]!.messages.at(-2)).toMatchObject({ role: 'assistant', reasoning_details: details })
  })

  it('tells the model when its arguments are not valid or the tool does not exist, without running anything', async () => {
    const { model, sent } = modelAnswering(calls('search', '{"query":'), calls('other', '{}'), says('Listo'))
    const tool: AgentTool = { name: 'search', description: '', parameters: {}, run: () => Promise.reject(new Error('must not run')) }
    expect((await model.reply(ask([tool]))).text).toBe('Listo')
    expect(sent[1]!.messages.at(-1)!.content).toContain('not a valid JSON object')
    // Cloudflare refuses the whole conversation if the bad arguments go back as they came.
    expect(sent[1]!.messages.at(-2)).toMatchObject({ tool_calls: [{ function: { name: 'search', arguments: '{}' } }] })
    expect(sent[2]!.messages.at(-1)!.content).toContain('Unknown tool other')
  })

  it('tries again when busy, also when the error comes inside a 200', async () => {
    const inside = () => Response.json({ error: { code: 502, message: 'provider down' } })
    const { model, sent } = modelAnswering(fails(429), inside, says('Hola'))
    expect((await model.reply(ask())).text).toBe('Hola')
    expect(sent).toHaveLength(3)
    await expect(modelAnswering(fails(503), fails(503), fails(503)).model.reply(ask())).rejects.toBeInstanceOf(ModelBusyError)
  })

  it('asks again when it stops without a word', async () => {
    const nothing = () => Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage })
    const { model, sent } = modelAnswering(nothing, says('Hola'))
    expect((await model.reply(ask())).text).toBe('Hola')
    expect(sent).toHaveLength(2)
  })

  it('does not insist without balance', async () => {
    const { model, sent } = modelAnswering(fails(402), says('Hola'))
    await expect(model.reply(ask())).rejects.toThrow('qwen/test 402')
    expect(sent).toHaveLength(1)
  })

  it('an empty answer or endless tool calls are failures, never an empty message to the customer', async () => {
    await expect(modelAnswering(says('  ')).model.reply(ask())).rejects.toThrow('gave no answer')
    const looping = Array.from({ length: LIMITS.maxToolRounds }, () => calls('x', '{}'))
    await expect(modelAnswering(...looping).model.reply(ask())).rejects.toThrow('kept calling tools')
  })
})

describe('createChatModel', () => {
  const key = 'k'.repeat(24)

  it('AGENT_MODEL chooses the provider; without its key there is no model', () => {
    expect(createChatModel({ name: 'qwen4-35b-a3b', geminiKey: key, openRouterKey: key }, LIMITS)).toBeInstanceOf(CompatibleModel)
    expect(createChatModel({ name: 'gemini-3.5-flash-lite', geminiKey: key, openRouterKey: key }, LIMITS)).toBeInstanceOf(GeminiModel)
    expect(createChatModel({ name: 'cloudflare-gemma-4-26b-a4b-it', cloudflareAccountId: 'a'.repeat(32), cloudflareToken: key }, LIMITS)).toBeInstanceOf(CompatibleModel)
    expect(createChatModel({ name: 'qwen4-35b-a3b', geminiKey: key }, LIMITS)).toBeNull()
    expect(createChatModel({ name: 'cloudflare-gemma-4-26b-a4b-it', cloudflareToken: key }, LIMITS)).toBeNull()
    expect(createChatModel({ name: 'gemini-3.5-flash-lite', openRouterKey: key }, LIMITS)).toBeNull()
  })

  it('through OpenRouter, only providers that keep nothing, under a price ceiling, may answer', async () => {
    const realFetch = globalThis.fetch
    let body: Record<string, unknown> = {}
    globalThis.fetch = ((_url: string, init: { body: string }) => {
      body = JSON.parse(init.body) as Record<string, unknown>
      return Promise.resolve(says('Hola')())
    }) as unknown as typeof fetch
    try {
      await createChatModel({ name: 'qwen4-35b-a3b', openRouterKey: key }, LIMITS)!.reply(ask())
    } finally {
      globalThis.fetch = realFetch
    }
    expect(body).toMatchObject({ reasoning: { effort: 'low' }, provider: { zdr: true, data_collection: 'deny', require_parameters: true, max_price: { prompt: 0.1, completion: 0.5 } } })
  })
})
