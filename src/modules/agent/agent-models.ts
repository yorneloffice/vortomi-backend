import type { ChatModel } from './chat-model.ts'
import { type CompatibleEndpoint, CompatibleModel } from './compatible-model.ts'
import { GeminiModel } from './gemini-model.ts'
import type { ModelLimits } from './model-call.ts'

/** The keys of every provider; each one unset leaves its models out. */
export interface ModelKeys {
  geminiKey?: string | undefined
  openRouterKey?: string | undefined
  cloudflareAccountId?: string | undefined
  cloudflareToken?: string | undefined
}

/** Where a model is and how to ask for it; null without its provider's key. */
type Offer = (keys: ModelKeys) => CompatibleEndpoint | null

/**
 * OpenRouter: one key for every model, and it picks which company runs it. So each request says what
 * we accept: nobody who keeps or trains on the customers' messages, no heavily compressed copies,
 * and a price ceiling (dollars per million tokens), since some charge double. Reasoning stays on at
 * its lowest: without it Qwen4 and Gemma 4 told customers their order was placed, or that they would
 * be attended, without calling the tool (measured 29 Dec 2026).
 */
const openRouter =
  (model: string, maxPrice: { prompt: number; completion: number }): Offer =>
  ({ openRouterKey }) =>
    openRouterKey
      ? {
          url: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: openRouterKey,
          model,
          extras: {
            reasoning: { effort: 'low' },
            provider: { zdr: true, data_collection: 'deny', require_parameters: true, quantizations: ['fp8', 'fp16', 'bf16'], max_price: maxPrice },
          },
        }
      : null

/** Cloudflare Workers AI: it runs the model itself. Its free allowance is per account and day (reset at 00:00 UTC). */
const cloudflare =
  (model: string): Offer =>
  ({ cloudflareAccountId, cloudflareToken }) =>
    cloudflareAccountId && cloudflareToken
      ? { url: `https://api.cloudflare.com/client/v4/accounts/${cloudflareAccountId}/ai/v1/chat/completions`, apiKey: cloudflareToken, model }
      : null

/** A model besides Google's: how the console names it, who runs it, and where it is asked. */
interface KnownModel {
  label: string
  provider: string
  offer: Offer
}

/**
 * The models the agent can think with besides Google's, by the name the console, AGENT_MODEL and
 * AGENT_BACKUP_MODELS use. Adding one is one line here (and in CONSOLE_MODELS to offer it there). The
 * price ceilings sit a little above the usual price (29 Dec 2026), so a small rise does not leave
 * the agent without a model.
 */
const OFFERS: Readonly<Record<string, KnownModel>> = {
  'qwen4-35b-a3b': { label: 'Qwen4 35B', provider: 'OpenRouter', offer: openRouter('qwen/qwen4-35b-a3b', { prompt: 0.1, completion: 0.5 }) },
  'gemma-4-26b-a4b-it': { label: 'Gemma 4', provider: 'OpenRouter', offer: openRouter('google/gemma-4-26b-a4b-it', { prompt: 0.15, completion: 0.5 }) },
  'deepseek-v4.1-flash': { label: 'DeepSeek V4.1 Flash', provider: 'OpenRouter', offer: openRouter('deepseek/deepseek-v4.1-flash-1214', { prompt: 0.1, completion: 0.4 }) },
  'cloudflare-gemma-4-26b-a4b-it': { label: 'Gemma 4', provider: 'Cloudflare', offer: cloudflare('@cf/google/gemma-4-26b-a4b-it') },
}

/** The ones the console offers (chosen 29 Dec 2026 after the exams), best first. */
export const CONSOLE_MODELS: readonly string[] = ['deepseek-v4.1-flash', 'cloudflare-gemma-4-26b-a4b-it', 'gemini-3.5-flash-lite']

const known = (name: string): KnownModel | undefined => (Object.hasOwn(OFFERS, name) ? OFFERS[name] : undefined)
const offerOf = (name: string): Offer | undefined => known(name)?.offer

/** Any name that is not one of the models above is taken as Google's. */
export const isGemini = (name: string): boolean => offerOf(name) === undefined

/** How the console names it; a Google model it does not know keeps its own name. */
export function aboutModel(name: string): { label: string; provider: string } {
  const { label, provider } = known(name) ?? { label: name === 'gemini-3.5-flash-lite' ? 'Gemini 3.5 Flash-Lite' : name, provider: 'Google' }
  return { label, provider }
}

/** Whether this model's provider has its key. */
export const hasItsKey = (name: string, keys: ModelKeys): boolean => {
  const offer = offerOf(name)
  return offer ? offer(keys) !== null : Boolean(keys.geminiKey)
}

/** One model by its name, ready to answer; null without its key. */
export function createChatModel({ name, ...keys }: ModelKeys & { name: string }, limits: ModelLimits): ChatModel | null {
  const offer = offerOf(name)
  if (offer) {
    const endpoint = offer(keys)
    return endpoint && new CompatibleModel(endpoint, limits)
  }
  return keys.geminiKey ? new GeminiModel(keys.geminiKey, name, limits) : null
}
