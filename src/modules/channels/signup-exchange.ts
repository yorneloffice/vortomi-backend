import { z } from 'zod'
import { WhatsAppApiError } from '../whatsapp/cloud-api.client.ts'
import type { BusinessTokenExchange } from '../whatsapp/meta-oauth.client.ts'

/** Why the signup code did not become a token: expired or used, another address, our app's keys, or anything else. */
export type SignupExchangeRefusal = 'signup_code_rejected' | 'signup_address_mismatch' | 'signup_app_rejected' | 'signup_exchange_failed'

const EXPIRED_CODE = 36007
const OTHER_ADDRESS = 36008
const USED_CODE = 36009
/** «Error validating client secret» and «Error validating application». */
const APP_REFUSED = new Set([1, 101])

/** Meta did not turn the code into a token. `detail` has only Meta's numbers: logged, never answered. */
export class SignupExchangeError extends Error {
  readonly code: SignupExchangeRefusal
  readonly detail: string

  constructor(cause: WhatsAppApiError) {
    super('Meta did not accept the signup code', { cause })
    this.name = 'SignupExchangeError'
    this.code = refusalFor(cause)
    this.detail = `${cause.message}, code ${cause.metaCode ?? 'none'}, subcode ${cause.metaSubcode ?? 'none'}`
  }
}

function refusalFor({ metaCode, metaSubcode }: WhatsAppApiError): SignupExchangeRefusal {
  if (metaSubcode === EXPIRED_CODE || metaSubcode === USED_CODE) return 'signup_code_rejected'
  if (metaSubcode === OTHER_ADDRESS) return 'signup_address_mismatch'
  return metaCode !== null && APP_REFUSED.has(metaCode) ? 'signup_app_rejected' : 'signup_exchange_failed'
}

/** Only a page of Meta's; anything else counts as not sent, so a change in their SDK never blocks a connection. */
export const metaWindowAddress = z.string().max(2048).refine(isMetaPage).optional().catch(undefined)

function isMetaPage(value: string): boolean {
  if (!URL.canParse(value)) return false
  const { protocol, hostname, username, password, port } = new URL(value)
  return protocol === 'https:' && hostname.endsWith('.facebook.com') && !username && !password && !port
}

/**
 * The code for the company's token. Meta's SDK opens its window with an address of its own, different
 * each time, and Meta may refuse the code without it (100/36008); its guide leaves it out, so that is
 * the second try.
 */
export async function exchangeSignupCode(exchange: BusinessTokenExchange, code: string, redirectUri?: string): Promise<string> {
  try {
    return await exchange.exchangeCode(code, redirectUri).catch((error: unknown) => {
      const otherAddress = error instanceof WhatsAppApiError && error.metaSubcode === OTHER_ADDRESS
      if (redirectUri && otherAddress) return exchange.exchangeCode(code)
      throw error
    })
  } catch (error) {
    if (error instanceof WhatsAppApiError) throw new SignupExchangeError(error)
    throw error
  }
}
