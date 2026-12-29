import { type AgentTool, type ChatModel, type ChatReply, type ChatRequest, ModelBusyError, ModelRefusedError } from './chat-model.ts'
import { type ModelLimits, errorMessage, retryAfterMs, runTool, withRetries } from './model-call.ts'

/** A model behind an OpenAI-style API, and what this provider must be told besides the conversation. */
export interface CompatibleEndpoint {
  /** The chat completions address. */
  url: string
  apiKey: string
  /** The model's id there, e.g. "qwen/qwen4-35b-a3b". */
  model: string
  /** Fields of the request that only this provider takes. */
  extras?: Readonly<Record<string, unknown>>
}

interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
/** What the model wrote, with its reasoning kept as it came: it goes back untouched while tools run. */
interface ModelMessage {
  content?: string | null
  tool_calls?: ToolCall[]
  reasoning?: string | null
  reasoning_details?: unknown[]
}
type Message =
  | { role: 'system' | 'user'; content: string }
  | ({ role: 'assistant' } & ModelMessage)
  | { role: 'tool'; tool_call_id: string; content: string }

interface ApiError {
  code?: number | string
  message?: string
}
interface CompletionResponse {
  choices?: { message?: ModelMessage; finish_reason?: string | null; error?: ApiError }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  error?: ApiError
}

/** Answers that mean "not now": too many requests, or the provider behind it down or slow. */
const BUSY = new Set([408, 429, 500, 502, 503, 504])

/**
 * Any model served through an OpenAI-style API (OpenRouter, Cloudflare...). Runs the tool loop
 * itself, as the Gemini adapter does. Which providers and models, and what each is told: agent-models.ts.
 */
export class CompatibleModel implements ChatModel {
  constructor(
    private readonly endpoint: CompatibleEndpoint,
    private readonly limits: ModelLimits,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async reply(request: ChatRequest): Promise<ChatReply> {
    const messages: Message[] = [{ role: 'system', content: request.system }, ...toMessages(request.history)]
    const usage = { inputTokens: 0, outputTokens: 0 }

    for (let round = 0; round < this.limits.maxToolRounds; round++) {
      const response = await withRetries(this.limits, () => this.call(messages, request.tools))
      usage.inputTokens += response.usage?.prompt_tokens ?? 0
      usage.outputTokens += response.usage?.completion_tokens ?? 0
      const choice = response.choices?.[0]
      const calls = choice?.message?.tool_calls ?? []
      if (!calls.length) {
        const text = choice?.message?.content?.trim()
        if (!text) throw new Error(`${this.endpoint.model} gave no answer (${choice?.finish_reason ?? 'empty'})`)
        return { text, usage }
      }
      const { content = null, reasoning, reasoning_details } = choice?.message ?? {}
      // Without its reasoning the model loses the thread and repeats the same call.
      messages.push({ role: 'assistant', content, tool_calls: calls.map(sendable), ...(reasoning_details ? { reasoning_details } : reasoning ? { reasoning } : {}) })
      messages.push(...(await Promise.all(calls.map((call) => toolMessage(request.tools, call)))))
    }
    throw new Error(`${this.endpoint.model} kept calling tools after ${this.limits.maxToolRounds} rounds`)
  }

  private async call(messages: Message[], tools: AgentTool[]): Promise<CompletionResponse> {
    const response = await this.fetchFn(this.endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.endpoint.apiKey}` },
      body: JSON.stringify({
        model: this.endpoint.model,
        messages,
        tools: tools.length ? tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) : undefined,
        max_tokens: this.limits.maxOutputTokens,
        ...this.endpoint.extras,
      }),
      signal: AbortSignal.timeout(this.limits.timeoutMs),
    })
    if (!response.ok) throw this.failure(response.status, await errorMessage(response), retryAfterMs(response))
    const body = (await response.json()) as CompletionResponse
    // A provider that fails once it started answers 200 with the error inside.
    const error = body.error ?? body.choices?.[0]?.error
    if (error) throw this.failure(Number(error.code), error.message ?? 'unknown error', null)
    const { message, finish_reason: finish } = body.choices?.[0] ?? {}
    // Now and then it stops without a word (Gemma, about 1 in 100): asking again is enough.
    if (finish === 'stop' && !message?.content?.trim() && !message?.tool_calls?.length) throw new ModelBusyError(`${this.endpoint.model} answered nothing`)
    return body
  }

  private failure(status: number, message: string, retryAfter: number | null): Error {
    return BUSY.has(status) ? new ModelBusyError(`${status} ${message}`, retryAfter, status) : new ModelRefusedError(`${this.endpoint.model} ${status}: ${message}`, status)
  }
}

/** Customer and business turns starting with the customer and alternating: some models refuse anything else. */
function toMessages(history: ChatRequest['history']): Message[] {
  const turns: { role: 'user' | 'assistant'; content: string }[] = []
  for (const turn of history) {
    const role = turn.from === 'customer' ? 'user' : 'assistant'
    if (!turns.length && role === 'assistant') continue
    const last = turns.at(-1)
    if (last?.role === role) last.content += `\n${turn.text}`
    else turns.push({ role, content: turn.text })
  }
  return turns
}

/** A call the model wrote badly goes back with no arguments: Cloudflare refuses the whole conversation otherwise. */
const sendable = (call: ToolCall): ToolCall =>
  readArguments(call.function.arguments) ? call : { ...call, function: { ...call.function, arguments: '{}' } }

async function toolMessage(tools: AgentTool[], call: ToolCall): Promise<Message> {
  const args = readArguments(call.function.arguments)
  const result = args ? await runTool(tools, call.function.name, args) : { error: 'The arguments are not a valid JSON object' }
  return { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result ?? null) }
}

/** The arguments come as text the model wrote: null when they are not a JSON object. */
function readArguments(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text || '{}')
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}
