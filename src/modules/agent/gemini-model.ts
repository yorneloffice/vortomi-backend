import { type AgentTool, type ChatModel, type ChatReply, type ChatRequest, ModelBusyError, ModelRefusedError } from './chat-model.ts'
import { type ModelLimits, errorMessage, retryAfterMs, runTool, withRetries } from './model-call.ts'

const API = 'https://generativelanguage.googleapis.com/v1beta/models'

/** A Gemini content: kept as the API returns it, so whatever it carries (thought signatures) goes back intact. */
interface Content {
  role: 'user' | 'model'
  parts: Part[]
}
type Part =
  | { text: string; thought?: boolean }
  | { functionCall: { name: string; args?: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } }

interface GenerateResponse {
  candidates?: { content?: Content; finishReason?: string }[]
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number }
  promptFeedback?: { blockReason?: string }
}

/**
 * Google's Gemini through its REST API (generateContent with function calling). Runs the tool
 * loop itself: the model asks for a tool, the agent's code runs it, the result goes back, until
 * the model writes the answer.
 */
export class GeminiModel implements ChatModel {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly limits: ModelLimits,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async reply(request: ChatRequest): Promise<ChatReply> {
    const contents = toContents(request.history)
    const usage = { inputTokens: 0, outputTokens: 0 }

    for (let round = 0; round < this.limits.maxToolRounds; round++) {
      const response = await withRetries(this.limits, () => this.call(request.system, contents, request.tools))
      usage.inputTokens += response.usageMetadata?.promptTokenCount ?? 0
      usage.outputTokens += (response.usageMetadata?.candidatesTokenCount ?? 0) + (response.usageMetadata?.thoughtsTokenCount ?? 0)
      const content = response.candidates?.[0]?.content
      if (!content?.parts?.length) throw new Error(`Gemini gave no answer (${response.promptFeedback?.blockReason ?? response.candidates?.[0]?.finishReason ?? 'empty'})`)

      const calls = content.parts.flatMap((part) => ('functionCall' in part ? [part.functionCall] : []))
      if (!calls.length) {
        const text = content.parts.flatMap((part) => ('text' in part && !part.thought ? [part.text] : [])).join('').trim()
        if (!text) throw new Error('Gemini answered with no text')
        return { text, usage }
      }
      contents.push(content)
      contents.push({ role: 'user', parts: await Promise.all(calls.map((call) => toolPart(request.tools, call))) })
    }
    throw new Error(`Gemini kept calling tools after ${this.limits.maxToolRounds} rounds`)
  }

  private async call(system: string, contents: Content[], tools: AgentTool[]): Promise<GenerateResponse> {
    const response = await this.fetchFn(`${API}/${encodeURIComponent(this.model)}:generateContent`, {
      method: 'POST',
      // The key goes in a header, never in the URL (it would end up in logs).
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: tools.length ? [{ functionDeclarations: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }] : undefined,
        generationConfig: { maxOutputTokens: this.limits.maxOutputTokens },
      }),
      signal: AbortSignal.timeout(this.limits.timeoutMs),
    })
    if (response.status === 429 || response.status === 500 || response.status === 503) {
      throw new ModelBusyError(`${response.status} ${await errorMessage(response)}`, retryAfterMs(response), response.status)
    }
    if (!response.ok) throw new ModelRefusedError(`Gemini ${response.status}: ${await errorMessage(response)}`, response.status)
    return (await response.json()) as GenerateResponse
  }
}

/** Customer and business turns as Gemini wants them: starting with the customer, alternating. */
function toContents(history: ChatRequest['history']): Content[] {
  const contents: Content[] = []
  for (const turn of history) {
    const role = turn.from === 'customer' ? 'user' : 'model'
    if (!contents.length && role === 'model') continue
    const last = contents.at(-1)
    if (last?.role === role) last.parts.push({ text: turn.text })
    else contents.push({ role, parts: [{ text: turn.text }] })
  }
  return contents
}

async function toolPart(tools: AgentTool[], call: { name: string; args?: Record<string, unknown> }): Promise<Part> {
  return { functionResponse: { name: call.name, response: { result: await runTool(tools, call.name, call.args ?? {}) } } }
}
