/** Supabase refused the address: another account already signs in with it. */
export class EmailInUseError extends Error {
  constructor() {
    super('Another account already uses that email')
    this.name = 'EmailInUseError'
  }
}

/** Changes the address a person signs in with, in Supabase Auth, which keeps it (our users row follows). */
export interface AccountEmails {
  change(userId: string, email: string): Promise<void>
}

/**
 * Supabase Auth's admin API with the project's secret key (env SUPABASE_SECRET_KEY), as
 * SupabaseAccountPasswords. The address is set as confirmed: nobody receives a confirmation mail,
 * our console typed it twice. Neither the key nor the address is ever logged.
 */
export class SupabaseAccountEmails implements AccountEmails {
  constructor(
    private readonly supabaseUrl: string,
    private readonly secretKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async change(userId: string, email: string): Promise<void> {
    const response = await this.fetchFn(`${this.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      headers: { apikey: this.secretKey, 'content-type': 'application/json' },
      body: JSON.stringify({ email, email_confirm: true }),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok) return
    if (response.status === 422) {
      const body = (await response.json().catch(() => null)) as { error_code?: string; code?: string } | null
      if (body?.error_code === 'email_exists' || body?.code === 'email_exists') throw new EmailInUseError()
    }
    throw new Error(`Supabase Auth refused the email change (${response.status})`)
  }
}
