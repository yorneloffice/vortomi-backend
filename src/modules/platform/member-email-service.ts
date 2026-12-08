import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { memberships, users } from '../../db/schema/index.ts'
import { type AccountEmails, EmailInUseError } from '../account/account-emails.ts'
import { MemberNotFoundError } from '../team/team-service.ts'
import type { StaffAccounts } from './staff-accounts.ts'

export const memberEmailInput = z.object({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) })

/** Why the address cannot be changed as asked. */
export class MemberEmailError extends Error {
  constructor(
    readonly code: 'email_taken' | 'member_is_staff' | 'email_change_unavailable',
    readonly status: 409 | 503,
  ) {
    super(code === 'email_taken' ? 'Another account already uses that email' : code === 'member_is_staff' ? 'Our own team is managed in Equipo' : 'Changing emails is not configured')
    this.name = 'MemberEmailError'
  }
}

/**
 * «Cambiar correo» of a company's person, from the console (mockup web-55): a misspelt address or a
 * person who changed it. It is the ACCOUNT's address, so it changes for every company they are in.
 * Their password stays; their sessions end, so they sign in again with the new one. Never for our own
 * team (their access is managed in Equipo), never to an address another account has.
 * Supabase Auth first: if it refuses, nothing changed here.
 */
export class MemberEmailService {
  constructor(
    private readonly db: Database,
    private readonly emails: AccountEmails | null,
    private readonly sessions: Pick<StaffAccounts, 'endSessions'>,
  ) {}

  async change(tenantId: string, userId: string, email: string): Promise<{ email: string; sessionsEnded: number }> {
    const [member] = await this.db
      .select({ email: users.email, platformRole: users.platformRole })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId)))
    if (!member) throw new MemberNotFoundError()
    if (member.platformRole) throw new MemberEmailError('member_is_staff', 409)
    if (member.email === email) return { email, sessionsEnded: 0 }
    const [other] = await this.db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (other) throw new MemberEmailError('email_taken', 409)
    if (!this.emails) throw new MemberEmailError('email_change_unavailable', 503)

    try {
      await this.emails.change(userId, email)
    } catch (error) {
      // An address only Supabase knows (an account that never joined a company).
      if (error instanceof EmailInUseError) throw new MemberEmailError('email_taken', 409)
      throw error
    }
    await this.db.update(users).set({ email }).where(eq(users.id, userId))
    return { email, sessionsEnded: await this.sessions.endSessions(userId) }
  }
}
