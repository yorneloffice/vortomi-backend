// The platform can have more than one Meta app sharing the webhook: the extra secrets are optional,
// comma-separated, and a short one stops the server instead of weakening the signature check.
import { describe, expect, it } from 'vitest'
import { EnvValidationError, loadEnv, signupSettings } from '../../src/config/env.ts'

const base = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  SUPABASE_URL: 'https://example.supabase.co',
  CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  META_APP_SECRET: 'a'.repeat(32),
  WEBHOOK_VERIFY_TOKEN: 'v'.repeat(24),
}

describe('META_ADDITIONAL_APP_SECRETS', () => {
  it('is empty when unset or blank', () => {
    expect(loadEnv({ ...base }).META_ADDITIONAL_APP_SECRETS).toEqual([])
    expect(loadEnv({ ...base, META_ADDITIONAL_APP_SECRETS: '  ' }).META_ADDITIONAL_APP_SECRETS).toEqual([])
  })

  it('splits and trims a comma-separated list', () => {
    const env = loadEnv({ ...base, META_ADDITIONAL_APP_SECRETS: ` ${'b'.repeat(32)} , ${'c'.repeat(32)} ,` })
    expect(env.META_ADDITIONAL_APP_SECRETS).toEqual(['b'.repeat(32), 'c'.repeat(32)])
  })

  it('refuses a secret that is too short', () => {
    expect(() => loadEnv({ ...base, META_ADDITIONAL_APP_SECRETS: 'short' })).toThrow(EnvValidationError)
  })
})

describe('«Conectar WhatsApp» (Embedded Signup) settings', () => {
  const signup = { META_SIGNUP_APP_ID: '1167128472338629', META_SIGNUP_APP_SECRET: 's'.repeat(32), META_SIGNUP_CONFIG_ID: '3023822601294020' }

  it('off when none is set; on with the three', () => {
    expect(signupSettings(loadEnv({ ...base }))).toBeNull()
    expect(signupSettings(loadEnv({ ...base, ...signup }))).toEqual({ appId: '1167128472338629', appSecret: 's'.repeat(32), configId: '3023822601294020' })
  })

  it('one missing stops the server instead of half a button', () => {
    expect(() => loadEnv({ ...base, ...signup, META_SIGNUP_CONFIG_ID: undefined })).toThrow(EnvValidationError)
    expect(() => loadEnv({ ...base, META_SIGNUP_APP_ID: 'abc', META_SIGNUP_APP_SECRET: 's'.repeat(32), META_SIGNUP_CONFIG_ID: '1' })).toThrow(EnvValidationError)
  })
})

describe('AGENT_MODEL', () => {
  it('is Gemini unless told otherwise; a model of another provider without its key stops the server', () => {
    expect(loadEnv({ ...base }).AGENT_MODEL).toBe('gemini-3.5-flash-lite')
    expect(loadEnv({ ...base, AGENT_MODEL: 'qwen4-35b-a3b', OPENROUTER_API_KEY: 'k'.repeat(24) }).AGENT_MODEL).toBe('qwen4-35b-a3b')
    expect(() => loadEnv({ ...base, AGENT_MODEL: 'qwen4-35b-a3b' })).toThrow('OPENROUTER_API_KEY')
    // Half of Cloudflare's pair is not enough.
    expect(() => loadEnv({ ...base, AGENT_MODEL: 'cloudflare-gemma-4-26b-a4b-it', CLOUDFLARE_AI_TOKEN: 'k'.repeat(40) })).toThrow('CLOUDFLARE_ACCOUNT_ID')
  })

  it('AGENT_BACKUP_MODELS: a list in order; one without its key stops the server', () => {
    expect(loadEnv({ ...base }).AGENT_BACKUP_MODELS).toEqual([])
    const keys = { OPENROUTER_API_KEY: 'k'.repeat(24), GEMINI_API_KEY: 'k'.repeat(24) }
    expect(loadEnv({ ...base, ...keys, AGENT_MODEL: 'deepseek-v4.1-flash', AGENT_BACKUP_MODELS: 'gemini-3.5-flash-lite, qwen4-35b-a3b' }).AGENT_BACKUP_MODELS).toEqual(['gemini-3.5-flash-lite', 'qwen4-35b-a3b'])
    expect(() => loadEnv({ ...base, ...keys, AGENT_BACKUP_MODELS: 'cloudflare-gemma-4-26b-a4b-it' })).toThrow('AGENT_BACKUP_MODELS')
    expect(() => loadEnv({ ...base, AGENT_BACKUP_MODELS: 'gemini-3.5-flash-lite' })).toThrow('AGENT_BACKUP_MODELS')
  })
})
