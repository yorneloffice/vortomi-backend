import { and, asc, eq, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import type { TemplateCategory, TemplateStatus } from '../../db/schema/enums.ts'
import { channelAccounts, messageTemplates } from '../../db/schema/index.ts'
import { withMember, type MemberScope } from '../access/member-scope.ts'
import type { ChannelCredentials } from '../channels/channel-credentials.ts'
import { type TenantScope, withTenant } from '../tenancy/tenant-scope.ts'
import { WhatsAppApiError, type TemplateRegistry } from '../whatsapp/cloud-api.client.ts'
import type { TemplateCategoryEvent, TemplateStatusEvent } from '../whatsapp/events.ts'
import { InvalidTemplateError, parameterCount } from './template-body.ts'
import { firstFreeName, technicalName } from './template-name.ts'

/**
 * What the company says the message is for, in its own words, and the type proposed to
 * Meta for it. Meta decides the final type (and the price) when it reviews the template.
 */
export const TEMPLATE_PURPOSES = { notice: 'utility', promotion: 'marketing' } as const satisfies Record<string, TemplateCategory>
type TemplatePurpose = keyof typeof TEMPLATE_PURPOSES

export const templateInput = z.object({
  // The name people see ("Aviso de pedido"); Vortomi builds Meta's technical name from it.
  displayName: z.string().trim().min(1).max(60),
  purpose: z.enum(Object.keys(TEMPLATE_PURPOSES) as [TemplatePurpose, ...TemplatePurpose[]]),
  language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default('es'),
  body: z.string().trim().min(1).max(1024),
  bodyExample: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  // Only needed when the company has more than one WhatsApp Business Account.
  wabaId: z.string().regex(/^\d+$/).optional(),
})
export type TemplateInput = z.infer<typeof templateInput>

/** Meta's review events -> our status. Unknown events leave the template as it is. */
const META_EVENTS: Record<string, TemplateStatus> = {
  APPROVED: 'approved',
  REINSTATED: 'approved',
  REJECTED: 'rejected',
  PENDING: 'pending',
  IN_APPEAL: 'pending',
  PAUSED: 'paused',
  DISABLED: 'disabled',
  PENDING_DELETION: 'disabled',
}

const columns = {
  id: messageTemplates.id,
  wabaId: messageTemplates.wabaId,
  name: messageTemplates.name,
  displayName: messageTemplates.displayName,
  language: messageTemplates.language,
  category: messageTemplates.category,
  metaCategory: messageTemplates.metaCategory,
  pendingCategory: messageTemplates.pendingCategory,
  pendingCategoryAt: messageTemplates.pendingCategoryAt,
  approvedAt: messageTemplates.approvedAt,
  status: messageTemplates.status,
  rejectionReason: messageTemplates.rejectionReason,
  submitError: messageTemplates.submitError,
  body: messageTemplates.body,
  bodyExample: messageTemplates.bodyExample,
}

/**
 * The company's templates. Creating one follows the outbound pattern: store it
 * (company transaction), submit it to Meta (no transaction), record Meta's answer
 * (new company transaction). Meta's verdict arrives later by webhook (applyStatus).
 */
export class TemplateService {
  constructor(
    private readonly db: Database,
    private readonly credentials: ChannelCredentials,
    private readonly registry: TemplateRegistry,
  ) {}

  async list(scope: MemberScope) {
    const rows = await scope.tx
      .select(columns)
      .from(messageTemplates)
      .where(eq(messageTemplates.tenantId, scope.tenantId))
      .orderBy(asc(messageTemplates.name), asc(messageTemplates.language))
    return rows.map((row) => withDueChange(row, new Date()))
  }

  async submit(tenantId: string, userId: string, input: TemplateInput) {
    if (parameterCount(input.body) !== input.bodyExample.length) throw new InvalidTemplateError('one example per parameter')

    const draft = await withMember(this.db, tenantId, userId, async (scope) => {
      if (scope.member.role !== 'admin') throw new TemplateAdminRequiredError()
      const wabaId = await this.wabaOf(scope, input.wabaId)
      const name = await this.freeName(scope, wabaId, input.language, technicalName(input.displayName))
      const [row] = await scope.tx
        .insert(messageTemplates)
        .values({
          tenantId,
          wabaId,
          name,
          displayName: input.displayName,
          language: input.language,
          category: TEMPLATE_PURPOSES[input.purpose],
          body: input.body,
          bodyExample: input.bodyExample,
        })
        .returning({ id: messageTemplates.id, wabaId: messageTemplates.wabaId, name: messageTemplates.name, category: messageTemplates.category })
      return row!
    })

    let outcome: { metaTemplateId: string; status: TemplateStatus; metaCategory: TemplateCategory | null } | { submitError: string }
    try {
      const accessToken = await this.credentials.accessTokenForWaba(tenantId, draft.wabaId)
      if (!accessToken) {
        outcome = { submitError: 'no_credentials' }
      } else {
        const answer = await this.registry.submitTemplate({
          wabaId: draft.wabaId,
          accessToken,
          name: draft.name,
          language: input.language,
          category: draft.category,
          body: input.body,
          bodyExample: input.bodyExample,
        })
        outcome = { metaTemplateId: answer.metaTemplateId, status: META_EVENTS[answer.status.toUpperCase()] ?? 'pending', metaCategory: answer.category }
      }
    } catch (error) {
      outcome = { submitError: error instanceof WhatsAppApiError ? error.message.slice(0, 300) : 'unexpected_error' }
    }

    return withTenant(this.db, tenantId, async ({ tx }) => {
      const [row] = await tx
        .update(messageTemplates)
        .set({ ...outcome, updatedAt: sql`now()` })
        .where(and(eq(messageTemplates.tenantId, tenantId), eq(messageTemplates.id, draft.id)))
        .returning(columns)
      return row!
    })
  }

  /** Meta's verdict on a template of this company (routed by WABA id). */
  async applyStatus(scope: TenantScope, event: TemplateStatusEvent): Promise<void> {
    const status = META_EVENTS[event.event]
    if (!status) return
    await scope.tx
      .update(messageTemplates)
      .set({
        status,
        rejectionReason: status === 'rejected' ? event.reason : null,
        ...(event.category ? { metaCategory: event.category } : {}),
        ...(status === 'approved' ? { approvedAt: sql`now()` } : {}),
        updatedAt: sql`now()`,
      })
      .where(byMetaId(scope.tenantId, event))
  }

  /** Meta changed the type of a template (what it costs), or announced when it will. */
  async applyCategory(scope: TenantScope, event: TemplateCategoryEvent): Promise<void> {
    const change = event.effectiveAt
      ? { pendingCategory: event.category, pendingCategoryAt: event.effectiveAt }
      : { metaCategory: event.category, pendingCategory: null, pendingCategoryAt: null }
    await scope.tx
      .update(messageTemplates)
      .set({ ...change, updatedAt: sql`now()` })
      .where(byMetaId(scope.tenantId, event))
  }

  /** Meta names are unique per account and language: "aviso", then "aviso_2", "aviso_3"... */
  private async freeName(scope: MemberScope, wabaId: string, language: string, base: string): Promise<string> {
    const rows = await scope.tx
      .select({ name: messageTemplates.name })
      .from(messageTemplates)
      .where(
        and(
          eq(messageTemplates.tenantId, scope.tenantId),
          eq(messageTemplates.wabaId, wabaId),
          eq(messageTemplates.language, language),
          or(eq(messageTemplates.name, base), sql`starts_with(${messageTemplates.name}, ${`${base}_`})`),
        ),
      )
    return firstFreeName(base, new Set(rows.map((row) => row.name)))
  }

  /** The WABA a new template goes to: the one asked for, or the company's only one. */
  private async wabaOf(scope: MemberScope, requested: string | undefined): Promise<string> {
    const wabas = await scope.tx
      .selectDistinct({ wabaId: channelAccounts.wabaId })
      .from(channelAccounts)
      .where(eq(channelAccounts.tenantId, scope.tenantId))
    const ids = wabas.map((row) => row.wabaId)
    if (requested) {
      if (!ids.includes(requested)) throw new InvalidTemplateError('unknown WhatsApp Business Account')
      return requested
    }
    if (ids.length !== 1) throw new InvalidTemplateError('choose the WhatsApp Business Account')
    return ids[0]!
  }
}

const byMetaId = (tenantId: string, event: { wabaId: string; metaTemplateId: string }) =>
  and(
    eq(messageTemplates.tenantId, tenantId),
    eq(messageTemplates.wabaId, event.wabaId),
    eq(messageTemplates.metaTemplateId, event.metaTemplateId),
  )

type TemplateRow = { metaCategory: TemplateCategory | null; pendingCategory: TemplateCategory | null; pendingCategoryAt: Date | null }

/** A change Meta announced whose date has passed already applies, even before its webhook arrives. */
export function withDueChange<T extends TemplateRow>(row: T, now: Date): T {
  if (!row.pendingCategory || !row.pendingCategoryAt || row.pendingCategoryAt > now) return row
  return { ...row, metaCategory: row.pendingCategory, pendingCategory: null, pendingCategoryAt: null }
}

export class TemplateAdminRequiredError extends Error {
  constructor() {
    super('Only admins create templates')
    this.name = 'TemplateAdminRequiredError'
  }
}
