import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { channelAccounts, contacts, conversationAssignees, conversations, membershipChannels, messageTemplates, messages } from '../../db/schema/index.ts'
import { type MemberScope, withMember } from '../access/member-scope.ts'
import { ContactNotFoundError } from '../contacts/contact-service.ts'
import type { ConversationQueries } from '../conversations/conversation-queries.ts'
import { upsertContact, upsertConversation } from '../conversations/conversation-upsert.ts'
import { ChannelNotFoundError, ChannelRemovedError } from '../team/channel-list.ts'
import { type OutboundService, type SendOutcome, TemplateNotUsableError } from './outbound.service.ts'
import { normalizePhone } from './phone-number.ts'

export const startConversationInput = z
  .object({
    channelAccountId: z.uuid(),
    // A customer already saved, or a new number typed by the person.
    contactId: z.uuid().optional(),
    phone: z.string().trim().min(1).max(30).optional(),
    templateId: z.uuid(),
    parameters: z.array(z.string().trim().min(1).max(1024)).max(20).default([]),
    clientMessageId: z.uuid(),
    // The person confirms the customer agreed to be written to (Meta's opt-in rule).
    optInConfirmed: z.literal(true),
  })
  .refine((input) => (input.contactId === undefined) !== (input.phone === undefined), { message: 'contactId or phone, not both' })
export type StartConversationInput = z.infer<typeof startConversationInput>

export interface StartResult {
  conversationId: string
  /** false: the customer already had a conversation; nothing was sent, the panel opens it. */
  created: boolean
  messageId?: number
  outcome?: SendOutcome
}

/** The customer has a conversation that someone else attends: an agent cannot take it from here. */
export class ConversationTakenError extends Error {
  constructor() {
    super('That customer already has a conversation attended by someone else')
    this.name = 'ConversationTakenError'
  }
}

/**
 * Writing first to a customer (mockup web-53). Only a template approved by Meta may open a
 * conversation, and the person confirms the customer agreed to receive messages.
 *   1. In the company transaction: the number is the person's, the template is usable there,
 *      the contact (created if new) records who confirmed the opt-in. A customer who already
 *      has a conversation gets it back instead of a second one. A new conversation is
 *      assigned to whoever started it.
 *   2. The template goes through OutboundService, which calls Meta outside any transaction.
 */
export class StartConversationService {
  constructor(
    private readonly db: Database,
    private readonly queries: ConversationQueries,
    private readonly outbound: OutboundService,
  ) {}

  async start(tenantId: string, userId: string, input: StartConversationInput): Promise<StartResult> {
    const opened = await withMember(this.db, tenantId, userId, (scope) => this.open(scope, input))
    if ('done' in opened) return opened.done

    const sent = await this.outbound.sendTemplate({
      tenantId,
      userId,
      conversationId: opened.conversationId,
      templateId: input.templateId,
      parameters: input.parameters,
      clientMessageId: input.clientMessageId,
    })
    return { conversationId: opened.conversationId, created: true, messageId: sent.messageId, outcome: sent.outcome }
  }

  private async open(scope: MemberScope, input: StartConversationInput): Promise<{ done: StartResult } | { conversationId: string }> {
    const { tx, tenantId, member } = scope

    // A retry of a request already handled answers with the first one and sends nothing.
    const [previous] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.clientMessageId, input.clientMessageId)))
    if (previous) {
      if (!(await this.queries.get(scope, previous.conversationId))) throw new ConversationTakenError()
      return { done: { conversationId: previous.conversationId, created: false, messageId: previous.id, outcome: 'already_sent' } }
    }

    const channel = await this.channelFor(scope, input.channelAccountId)
    await this.checkTemplate(scope, input.templateId, channel.wabaId)

    const contactId = input.phone !== undefined ? await upsertContact(scope, channel.id, normalizePhone(input.phone)) : await this.savedContact(scope, input)
    const existing = await this.conversationOf(scope, contactId)
    if (existing) {
      // What the person cannot see stays hidden: they only learn someone else attends it.
      if (!(await this.queries.get(scope, existing))) throw new ConversationTakenError()
      return { done: { conversationId: existing, created: false } }
    }

    await tx
      .update(contacts)
      .set({ optInConfirmedAt: sql`now()`, optInConfirmedBy: member.userId })
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)))
    const conversationId = await upsertConversation(scope, contactId, { lastActivityAt: new Date() })
    await tx.insert(conversationAssignees).values({ tenantId, conversationId, userId: member.userId }).onConflictDoNothing()
    return { conversationId }
  }

  /** Admins write from any number of the company; agents only from the numbers given to them. */
  private async channelFor(scope: MemberScope, channelAccountId: string) {
    const { tx, tenantId, member } = scope
    const [channel] = await tx
      .select({ id: channelAccounts.id, wabaId: channelAccounts.wabaId, statusReason: channelAccounts.statusReason })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.id, channelAccountId)))
    if (!channel) throw new ChannelNotFoundError()
    if (member.role !== 'admin') {
      const [own] = await tx
        .select({ id: membershipChannels.channelAccountId })
        .from(membershipChannels)
        .where(
          and(
            eq(membershipChannels.tenantId, tenantId),
            eq(membershipChannels.userId, member.userId),
            eq(membershipChannels.channelAccountId, channelAccountId),
          ),
        )
      if (!own) throw new ChannelNotFoundError()
    }
    if (channel.statusReason === 'removed') throw new ChannelRemovedError()
    return channel
  }

  /** Checked before anything is created: a refused template leaves no empty conversation behind. */
  private async checkTemplate(scope: MemberScope, templateId: string, wabaId: string): Promise<void> {
    const [template] = await scope.tx
      .select({ status: messageTemplates.status, wabaId: messageTemplates.wabaId })
      .from(messageTemplates)
      .where(and(eq(messageTemplates.tenantId, scope.tenantId), eq(messageTemplates.id, templateId)))
    if (!template) throw new TemplateNotUsableError('not found')
    if (template.status !== 'approved') throw new TemplateNotUsableError('not approved by Meta')
    if (template.wabaId !== wabaId) throw new TemplateNotUsableError('belongs to another WhatsApp Business Account')
  }

  /** A saved customer of that number. Agents never reach one they cannot see. */
  private async savedContact(scope: MemberScope, input: StartConversationInput): Promise<string> {
    const [contact] = await scope.tx
      .select({ id: contacts.id, channelAccountId: contacts.channelAccountId })
      .from(contacts)
      .where(and(eq(contacts.tenantId, scope.tenantId), eq(contacts.id, input.contactId!)))
    if (!contact || contact.channelAccountId !== input.channelAccountId) throw new ContactNotFoundError()
    return contact.id
  }

  private async conversationOf(scope: MemberScope, contactId: string): Promise<string | null> {
    const [row] = await scope.tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.tenantId, scope.tenantId), eq(conversations.contactId, contactId)))
    return row?.id ?? null
  }
}
