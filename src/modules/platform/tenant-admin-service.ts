import { and, asc, count, eq, gt, inArray, max, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { TENANT_PLANS } from '../../db/schema/enums.ts'
import { timeZone } from '../../shared/time-zone.ts'
import { channelAccounts, channelAppChecks, channelCredentials, invitations, memberships, messages, tenants, users } from '../../db/schema/index.ts'
import type { ChannelCredentials } from '../channels/channel-credentials.ts'
import type { InvitationService } from '../team/invitation-service.ts'
import type { WabaDirectory } from '../whatsapp/cloud-api.client.ts'
import { NumberNotInAccountError, NumberTakenError, fromMeta } from './channel-errors.ts'
import { grantFreePlan, startFreePlan } from '../subscriptions/free-plan.ts'

export class TenantNotFoundError extends Error {
  constructor() {
    super('Company not found')
    this.name = 'TenantNotFoundError'
  }
}

/** Only a sign-up in progress without a number is opened by inviting its owner. */
export class NotADraftError extends Error {
  constructor() {
    super('Only a draft without a number can be opened to its owner')
    this.name = 'NotADraftError'
  }
}

/** Only a sign-up left half way, with nothing in it yet (no number, people or invitation), can be discarded. */
export class NotDiscardableError extends Error {
  constructor() {
    super('Only an empty draft can be discarded')
    this.name = 'NotDiscardableError'
  }
}

export class WabaTakenError extends Error {
  constructor() {
    super('That WhatsApp Business Account belongs to another company')
    this.name = 'WabaTakenError'
  }
}

/** "j 41.234.567 8" -> "J-41234567-8"; only the shape is checked (documentations/03). */
const taxId = z
  .string()
  .transform((raw) => raw.toUpperCase().replace(/[^JVEGPC0-9]/g, ''))
  .refine((clean) => /^[JVEGPC]\d{9}$/.test(clean), 'RIF: letra y 9 dígitos')
  .transform((clean) => `${clean[0]}-${clean.slice(1, 9)}-${clean[9]}`)


export const tenantInput = z.object({
  name: z.string().trim().min(1).max(80),
  // One of the platform's business types; under «other», what the company does, for our team.
  businessType: z.string().regex(/^[a-z0-9_]{2,40}$/),
  businessTypeOther: z.string().trim().max(60).default(''),
  city: z.string().trim().max(60).default(''),
  timezone: timeZone.default('America/Caracas'),
  plan: z.enum(TENANT_PLANS),
  legalName: z.string().trim().min(1).max(160),
  taxId,
  fiscalAddress: z.string().trim().min(1).max(300),
})
export type TenantInput = z.infer<typeof tenantInput>

export const tenantStatusInput = z.object({ status: z.enum(['active', 'suspended', 'cancelled']) })

const digits = z.string().trim().regex(/^\d{5,25}$/)
export const lookupInput = z.object({ wabaId: digits, accessToken: z.string().trim().min(20).max(1024) })
// How the number is shown comes from Meta when connecting; a typed one is ignored.
export const channelInput = lookupInput.extend({
  phoneNumberId: digits,
  label: z.string().trim().min(1).max(40),
})
export type ChannelInput = z.infer<typeof channelInput>

export const adminInvitationInput = z.object({
  name: z.string().trim().min(1).max(80),
  // Trimmed before checking: a pasted address often brings spaces.
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
})

const slugify = (text: string) =>
  text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'empresa'

const tenantColumns = {
  id: tenants.id,
  name: tenants.name,
  slug: tenants.slug,
  status: tenants.status,
  plan: tenants.plan,
  businessType: tenants.businessType,
  businessTypeOther: tenants.businessTypeOther,
  city: tenants.city,
  timezone: tenants.timezone,
  legalName: tenants.legalName,
  taxId: tenants.taxId,
  fiscalAddress: tenants.fiscalAddress,
  createdAt: tenants.createdAt,
}

/**
 * The platform console's work on companies (our own team, server role). Platform data only:
 * names, numbers, people and counts. Nothing here reads a conversation or a contact; the
 * sign-up test only learns WHEN a message arrived, never what it says.
 */
export class TenantAdminService {
  constructor(
    private readonly db: Database,
    private readonly invitations: InvitationService,
    private readonly credentials: ChannelCredentials,
    private readonly waba: WabaDirectory,
  ) {}

  async list() {
    const [rows, channels, people] = await Promise.all([
      this.db.select(tenantColumns).from(tenants).orderBy(asc(tenants.name)),
      this.db
        // statusReason: a number the company took out of Vortomi is not a problem to flag (mockup web-54).
        .select({ tenantId: channelAccounts.tenantId, id: channelAccounts.id, label: channelAccounts.label, displayNumber: channelAccounts.displayNumber, status: channelAccounts.status, statusReason: channelAccounts.statusReason })
        .from(channelAccounts)
        .orderBy(asc(channelAccounts.label)),
      this.db
        .select({ tenantId: memberships.tenantId, total: count() })
        .from(memberships)
        .where(eq(memberships.status, 'active'))
        .groupBy(memberships.tenantId),
    ])
    const totals = new Map(people.map((p) => [p.tenantId, p.total]))
    return rows.map((tenant) => ({
      ...tenant,
      channels: channels.filter((c) => c.tenantId === tenant.id).map(({ tenantId: _t, ...c }) => c),
      memberCount: totals.get(tenant.id) ?? 0,
    }))
  }

  async detail(tenantId: string) {
    const tenant = await this.tenant(tenantId)
    const [channels, people, invitations] = await Promise.all([
      this.db
        .select({
          id: channelAccounts.id,
          label: channelAccounts.label,
          displayNumber: channelAccounts.displayNumber,
          phoneNumberId: channelAccounts.phoneNumberId,
          wabaId: channelAccounts.wabaId,
          status: channelAccounts.status,
          statusReason: channelAccounts.statusReason,
          statusChangedAt: channelAccounts.statusChangedAt,
          // Who took it out of Vortomi (status_reason removed, mockup web-54).
          removedByName: sql<string | null>`(select u.name from ${users} u where u.id = ${channelAccounts.removedBy})`,
          tokenExpiresAt: channelAccounts.tokenExpiresAt,
          // Whether it can send: the token itself never leaves the server.
          hasToken: sql<boolean>`exists (select 1 from ${channelCredentials} cc where cc.channel_account_id = ${channelAccounts.id})`,
          // Who else receives its messages (mockup web-31): null until the watch first reads it.
          apps: channelAppChecks.apps,
          appsCheckedAt: channelAppChecks.checkedAt,
          appsFailedAt: channelAppChecks.failedAt,
        })
        .from(channelAccounts)
        .leftJoin(channelAppChecks, eq(channelAppChecks.channelAccountId, channelAccounts.id))
        .where(eq(channelAccounts.tenantId, tenantId))
        .orderBy(asc(channelAccounts.label)),
      this.db
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          role: memberships.role,
          status: memberships.status,
          isOwner: memberships.isOwner,
          // The console may name them (mockup web-30): «también en Mueblería Valle».
          otherCompanies: sql<string[]>`coalesce((select array_agg(t.name order by t.name) from ${memberships} o join ${tenants} t on t.id = o.tenant_id
            where o.user_id = ${memberships.userId} and o.tenant_id <> ${memberships.tenantId}), '{}')`,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.tenantId, tenantId))
        .orderBy(asc(users.name)),
      this.invitations.listIn(this.db, tenantId),
    ])
    return { ...tenant, channels, members: people, invitations }
  }

  /** A new company starts as a draft: nobody can enter it until it is activated. */
  async create(input: TenantInput) {
    const slug = await this.freeSlug(slugify(input.name))
    const [row] = await this.db.insert(tenants).values({ ...input, slug, status: 'draft' }).returning(tenantColumns)
    return row!
  }

  async update(tenantId: string, input: TenantInput) {
    const [row] = await this.db.update(tenants).set(input).where(eq(tenants.id, tenantId)).returning(tenantColumns)
    if (!row) throw new TenantNotFoundError()
    return row
  }

  /**
   * Deletes a sign-up left half way (a repeated attempt, a company that will not join). Only while it is
   * empty: no number, no people, no invitation. Nothing cascades, so any other row of the company
   * makes the database refuse, and the draft stays.
   */
  async discardDraft(tenantId: string): Promise<void> {
    await this.tenant(tenantId)
    const empty = and(
      eq(tenants.id, tenantId),
      inArray(tenants.status, ['draft', 'awaiting_channel']),
      sql`not exists (select 1 from ${channelAccounts} c where c.tenant_id = ${tenants.id})`,
      sql`not exists (select 1 from ${memberships} m where m.tenant_id = ${tenants.id})`,
      sql`not exists (select 1 from ${invitations} i where i.tenant_id = ${tenants.id})`,
    )
    const deleted = await this.db
      .delete(tenants)
      .where(empty)
      .returning({ id: tenants.id })
      .catch((error: unknown) => {
        // 23503: another table still points at it.
        if ((error as { cause?: { code?: string } }).cause?.code === '23503') throw new NotDiscardableError()
        throw error
      })
    if (!deleted.length) throw new NotDiscardableError()
  }

  /** A number is not needed to be live (it is connected later); suspending keeps every row and only closes the door. */
  async setStatus(tenantId: string, status: 'active' | 'suspended' | 'cancelled') {
    await this.tenant(tenantId)
    await this.db.update(tenants).set({ status }).where(eq(tenants.id, tenantId))
    if (status !== 'active') return
    // Live with a number: the days of its free plan start now; without one, when it connects it (documentations/18).
    const [channel] = await this.db.select({ id: channelAccounts.id }).from(channelAccounts).where(eq(channelAccounts.tenantId, tenantId)).limit(1)
    await (channel ? startFreePlan : grantFreePlan)(this.db, tenantId)
  }

  /**
   * The numbers of an account, whether each one is already in Vortomi (here or elsewhere), and whether
   * Meta verified the business that owns it (null: Meta did not say, and the console says so).
   * removedHere: this company took it out keeping its history (mockup web-54); connecting it brings it back.
   */
  async lookupNumbers(tenantId: string, wabaId: string, accessToken: string) {
    await this.tenant(tenantId)
    const owner = await this.wabaOwner(wabaId, tenantId)
    const [numbers, verification] = await Promise.all([
      fromMeta(this.waba.listNumbers(wabaId, accessToken)),
      // Only informative: an account whose verification cannot be read is still found.
      this.waba.businessVerification(wabaId, accessToken).catch(() => null),
    ])
    const known = numbers.length
      ? await this.db
          .select({ phoneNumberId: channelAccounts.phoneNumberId, tenantId: channelAccounts.tenantId, tenantName: tenants.name, statusReason: channelAccounts.statusReason })
          .from(channelAccounts)
          .innerJoin(tenants, eq(tenants.id, channelAccounts.tenantId))
          .where(inArray(channelAccounts.phoneNumberId, numbers.map((n) => n.phoneNumberId)))
      : []
    return {
      wabaTakenBy: owner,
      businessVerified: verification === null ? null : verification === 'verified',
      numbers: numbers.map((n) => {
        const taken = known.find((k) => k.phoneNumberId === n.phoneNumberId)
        const here = taken?.tenantId === tenantId
        const removedHere = here && taken.statusReason === 'removed'
        return { ...n, takenBy: taken && !here ? taken.tenantName : null, alreadyHere: here && !removedHere, removedHere }
      }),
    }
  }

  /**
   * Stores the number for the company with its token (encrypted), and subscribes our app to
   * the account so its messages reach us. Meta confirms the number is in that account and gives
   * how it is shown; the typed one is not trusted. A draft moves to "awaiting the number test".
   * Also for a company already working (mockup web-55). A number this company took out keeping its
   * history keeps its row and comes back with its conversations, as with «Conectar con WhatsApp».
   */
  async connectChannel(tenantId: string, input: ChannelInput) {
    const tenant = await this.tenant(tenantId)
    if (await this.wabaOwner(input.wabaId, tenantId)) throw new WabaTakenError()
    const number = (await fromMeta(this.waba.listNumbers(input.wabaId, input.accessToken))).find((n) => n.phoneNumberId === input.phoneNumberId)
    if (!number) throw new NumberNotInAccountError()
    const [existing] = await this.db
      .select({ id: channelAccounts.id, tenantId: channelAccounts.tenantId, statusReason: channelAccounts.statusReason })
      .from(channelAccounts)
      .where(eq(channelAccounts.phoneNumberId, input.phoneNumberId))
    // Another company's, or already working here: «Cambiar número o clave» is for a new token.
    if (existing && (existing.tenantId !== tenantId || existing.statusReason !== 'removed')) throw new NumberTakenError()
    const channelId = existing ? await this.revive(existing.id, input, number.displayNumber) : await this.insertChannel(tenantId, input, number.displayNumber)
    await this.credentials.store(tenantId, channelId, input.accessToken)
    if (tenant.status === 'draft') await this.db.update(tenants).set({ status: 'awaiting_channel' }).where(eq(tenants.id, tenantId))
    // Already live without a number: this is its first one, and the days of its free plan start now.
    if (tenant.status === 'active') await startFreePlan(this.db, tenantId)
    // Without the subscription nothing arrives; the number is kept and the console says so.
    const subscribed = await this.waba.subscribeApp(input.wabaId, input.accessToken).then(
      () => true,
      () => false,
    )
    return { id: channelId, subscribed, revived: Boolean(existing) }
  }

  private async insertChannel(tenantId: string, input: ChannelInput, displayNumber: string): Promise<string> {
    const [channel] = await this.db
      .insert(channelAccounts)
      .values({ tenantId, wabaId: input.wabaId, phoneNumberId: input.phoneNumberId, displayNumber, label: input.label })
      .returning({ id: channelAccounts.id })
    return channel!.id
  }

  /** Back from «Desconectado por la empresa»: same row, so its conversations come back with it. */
  private async revive(channelId: string, input: ChannelInput, displayNumber: string): Promise<string> {
    await this.db
      .update(channelAccounts)
      .set({ wabaId: input.wabaId, displayNumber, label: input.label, status: 'connected', statusReason: null, statusChangedAt: sql`now()`, removedBy: null, tokenExpiresAt: null })
      .where(eq(channelAccounts.id, channelId))
    return channelId
  }

  /** The sign-up test: has a customer message reached this company since `since`? When, not what. */
  async lastInbound(tenantId: string, since: Date) {
    await this.tenant(tenantId)
    const [row] = await this.db
      .select({ at: max(messages.createdAt) })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.direction, 'in'), gt(messages.createdAt, since)))
    return { receivedAt: row?.at ?? null }
  }

  /**
   * An admin of the company, from the sign-up or later from its page (mockup web-55): every number,
   * sees everything. The link comes back once. Numbers taken out of Vortomi are left out.
   */
  async inviteAdmin(tenantId: string, input: { name: string; email: string }, invitedBy: string) {
    await this.tenant(tenantId)
    const channels = await this.db
      .select({ id: channelAccounts.id })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.tenantId, tenantId), sql`${channelAccounts.statusReason} is distinct from 'removed'`))
    return this.invitations.createIn(
      this.db,
      tenantId,
      { ...input, role: 'admin', canSeeOthers: true, channelAccountIds: channels.map((c) => c.id) },
      invitedBy,
    )
  }

  /**
   * The sign-up ends without a number: the owner's admin invitation is created and the company is
   * live, in one step. Its owner enters the whole panel and connects the WhatsApp when they want
   * (Canales y equipo). Only a draft without a number: the manual path (we connect it) stays as it was.
   */
  async inviteOwner(tenantId: string, input: { name: string; email: string }, invitedBy: string) {
    await this.tenant(tenantId)
    return this.db.transaction(async (tx) => {
      const opened = await tx
        .update(tenants)
        .set({ status: 'active' })
        .where(
          and(
            eq(tenants.id, tenantId),
            eq(tenants.status, 'draft'),
            sql`not exists (select 1 from ${channelAccounts} c where c.tenant_id = ${tenants.id})`,
          ),
        )
        .returning({ id: tenants.id })
      if (!opened.length) throw new NotADraftError()
      await grantFreePlan(tx, tenantId)
      return this.invitations.createIn(tx, tenantId, { ...input, role: 'admin', canSeeOthers: true, channelAccountIds: [] }, invitedBy)
    })
  }

  async renewInvitation(tenantId: string, invitationId: string) {
    return this.invitations.renewIn(this.db, tenantId, invitationId)
  }

  async revokeInvitation(tenantId: string, invitationId: string) {
    return this.invitations.revokeIn(this.db, tenantId, invitationId)
  }

  private async tenant(tenantId: string) {
    const [row] = await this.db.select(tenantColumns).from(tenants).where(eq(tenants.id, tenantId))
    if (!row) throw new TenantNotFoundError()
    return row
  }

  /** The other company that already has this account, if any (one company per account, 0011). */
  private async wabaOwner(wabaId: string, tenantId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ name: tenants.name })
      .from(channelAccounts)
      .innerJoin(tenants, eq(tenants.id, channelAccounts.tenantId))
      .where(and(eq(channelAccounts.wabaId, wabaId), ne(channelAccounts.tenantId, tenantId)))
      .limit(1)
    return row?.name ?? null
  }

  private async freeSlug(base: string): Promise<string> {
    const taken = await this.db.select({ slug: tenants.slug }).from(tenants).where(sql`${tenants.slug} like ${`${base}%`}`)
    const used = new Set(taken.map((t) => t.slug))
    if (!used.has(base)) return base
    for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`
  }
}
