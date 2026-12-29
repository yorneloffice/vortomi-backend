import type { Platform } from '../knowledge/platform.ts'
import type { AiFailure } from '../../db/schema/index.ts'
import { type AgentTool, ModelBusyError, ModelRefusedError } from './chat-model.ts'

// What every model adapter does the same way, whoever provides the model: how far one answer may
// go, trying again a call that failed for a moment, and running the tools the model asks for.

/** How far one answer may go with the model (knowledge/platform/settings.json). */
export interface ModelLimits {
  /** Model turns that may call tools before the agent must have answered. */
  maxToolRounds: number
  maxOutputTokens: number
  /** Gemini's free tier takes 20-30 s per call (measured 29 Oct 2026); paid answers in seconds. */
  timeoutMs: number
  /** Waits before trying again a call that failed for a moment (busy, overloaded, slow, network). */
  retryDelaysMs: readonly number[]
  /** The provider's own "try again in N s" is followed up to this long. */
  maxRetryAfterMs: number
}

/** With another model behind it, one gives up sooner: the customer is waiting. */
export const modelLimits = ({ settings: { model } }: Platform, { hasBackup = false } = {}): ModelLimits => ({
  maxToolRounds: model.max_tool_rounds,
  maxOutputTokens: model.max_output_tokens,
  timeoutMs: (hasBackup ? model.with_backup.timeout_seconds : model.timeout_seconds) * 1000,
  retryDelaysMs: (hasBackup ? model.with_backup.retry_delays_seconds : model.retry_delays_seconds).map((s) => s * 1000),
  maxRetryAfterMs: model.max_retry_after_seconds * 1000,
})

/**
 * One model call, tried again when it failed only for a moment (busy, overloaded, too slow or the
 * network): a customer should not be passed to a person because the provider hiccupped once.
 */
export async function withRetries<T>(limits: Pick<ModelLimits, 'retryDelaysMs' | 'maxRetryAfterMs'>, call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      const delay = limits.retryDelaysMs[attempt]
      if (delay === undefined || !passing(error)) throw error
      // The provider's own "try again in N s" wins, within limits (at most 10 times our own wait, and 15 s).
      await sleep(error instanceof ModelBusyError && error.retryAfterMs ? Math.min(error.retryAfterMs, limits.maxRetryAfterMs, Math.max(delay, 1) * 10) : delay)
    }
  }
}

/** Runs a tool the model asked for; what goes wrong is told to the model, so it can correct itself. */
export async function runTool(tools: readonly AgentTool[], name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = tools.find((t) => t.name === name)
  if (!tool) return { error: `Unknown tool ${name}` }
  try {
    return await tool.run(args)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Tool failed' }
  }
}

/** The `retry-after` header in milliseconds, when it gives seconds. */
export function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

/** What the provider says went wrong: `{ error: { message } }` (Google, OpenRouter) or `{ errors: [{ message }] }` (Cloudflare). */
export async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string }; errors?: { message?: string }[] }
    return body.error?.message ?? body.errors?.[0]?.message ?? response.statusText
  } catch {
    return response.statusText
  }
}

/** Why a model did not answer, in the few reasons the console tells apart. */
export function failureReason(error: unknown): AiFailure {
  if (isTimeout(error)) return 'slow'
  if (isNetwork(error)) return 'down'
  if (!(error instanceof ModelBusyError || error instanceof ModelRefusedError)) return 'other'
  const { status, message } = error
  if (status === 402) return 'no_credit'
  // Google answers 400 to a wrong key.
  if (status === 401 || status === 403 || /api key/i.test(message)) return 'bad_key'
  if (status === 429) return 'limit'
  return status !== null && (status === 408 || status >= 500) ? 'down' : 'other'
}

/** A failure worth one more try: the model busy, a timeout or the network; never a refused request. */
function passing(error: unknown): boolean {
  return error instanceof ModelBusyError || isTimeout(error) || isNetwork(error)
}

const isTimeout = (error: unknown): boolean => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
const isNetwork = (error: unknown): boolean => error instanceof TypeError && error.message.includes('fetch')

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
