import { type SQL, and, desc, eq, exists, ilike, or, sql } from 'drizzle-orm'
import { contactTags, contacts, conversations, mediaFiles, messageMedia, messageStatusEvents, messages, orderReceipts, orders } from '../../db/schema/index.ts'
import type { DeliveryStatus, MessageType } from '../../db/schema/enums.ts'
import { type Cursor, encodeCursor, likePattern } from '../../shared/pagination.ts'
import type { MemberScope } from '../access/member-scope.ts'
import { assignedTo, assigneeIds, unassigned, visibleConversations } from './visibility.ts'
import { waiting } from './waiting.ts'

export type DeliveryState = DeliveryStatus | 'pending'

export type InboxView = 'mine' | 'unassigned' | 'all'

export interface ConversationFilters {
  view: InboxView
  channelAccountId?: string | undefined
  tagId?: string | undefined
  search?: string | undefined
  cursor?: Cursor | undefined
  limit: number
}

export interface LastMessage {
  direction: 'in' | 'out'
  type: MessageType
  body: string | null
  createdAt: string
}

// Correlated subqueries, both served by messages_conversation_created_idx.
const unreadCount = sql<number>`(
  select count(*)::int from ${messages} m
  where m.tenant_id = ${conversations.tenantId} and m.conversation_id = ${conversations.id} and m.direction = 'in'
    and (${conversations.lastReadAt} is null or m.created_at > ${conversations.lastReadAt}))`

const lastMessage = sql<LastMessage | null>`(
  select json_build_object('direction', m.direction, 'type', m.type, 'body', m.body, 'createdAt', m.created_at)
  from ${messages} m
  where m.tenant_id = ${conversations.tenantId} and m.conversation_id = ${conversations.id}
  order by m.created_at desc, m.id desc limit 1)`

const columns = {
  id: conversations.id,
  status: conversations.status,
  assigneeIds,
  // The sales agent passed it to a person: it stays quiet here until an admin hands it back.
  handoffReason: conversations.handoffReason,
  handoffAt: conversations.handoffAt,
  // The owner is answering from the phone: the agent is quiet here until then.
  agentPausedUntil: conversations.agentPausedUntil,
  // Who: a member of the team, or null for the owner on the phone.
  agentPausedByUserId: conversations.agentPausedByUserId,
  // What it needs from a person now («Por atender»), or null.
  waiting,
  lastActivityAt: conversations.lastActivityAt,
  channelAccountId: contacts.channelAccountId,
  contact: { id: contacts.id, waId: contacts.waId, name: contacts.name, displayName: contacts.displayName },
  // The 24 h window Meta allows free-form replies in, opened by the customer's last message.
  serviceWindowExpiresAt: sql<Date | null>`${contacts.lastInboundAt} + interval '24 hours'`.mapWith(contacts.lastInboundAt),
  unreadCount,
  lastMessage,
  cursorAt: sql<string>`${conversations.lastActivityAt}::text`,
}

/** Read side of the inbox. Every query is limited to what the member may see (visibility.ts). */
export class ConversationQueries {
  async list(scope: MemberScope, filters: ConversationFilters) {
    const { tx, member } = scope
    const conditions: (SQL | undefined)[] = [visibleConversations(member), viewFilter(filters.view, member.userId)]
    if (filters.channelAccountId) conditions.push(eq(contacts.channelAccountId, filters.channelAccountId))
    if (filters.tagId) {
      conditions.push(
        exists(
          tx
            .select({ one: sql`1` })
            .from(contactTags)
            .where(and(eq(contactTags.tenantId, conversations.tenantId), eq(contactTags.contactId, contacts.id), eq(contactTags.tagId, filters.tagId))),
        ),
      )
    }
    if (filters.search) {
      const pattern = likePattern(filters.search)
      conditions.push(or(ilike(contacts.name, pattern), ilike(contacts.displayName, pattern), ilike(contacts.waId, pattern)))
    }
    if (filters.cursor) {
      conditions.push(sql`(${conversations.lastActivityAt}, ${conversations.id}) < (${filters.cursor.at}::timestamptz, ${filters.cursor.id}::uuid)`)
    }

    const rows = await tx
      .select(columns)
      .from(conversations)
      .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
      .where(and(...conditions))
      .orderBy(desc(conversations.lastActivityAt), desc(conversations.id))
      .limit(filters.limit + 1)

    const page = rows.slice(0, filters.limit)
    const last = page.at(-1)
    return {
      items: page.map(withoutCursor),
      nextCursor: rows.length > filters.limit && last ? encodeCursor({ at: last.cursorAt, id: last.id }) : null,
    }
  }

  /** One conversation, or null when it does not exist OR the member may not see it (same answer). */
  async get(scope: MemberScope, conversationId: string) {
    const { tx, member } = scope
    const [row] = await tx
      .select(columns)
      .from(conversations)
      .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
      .where(and(eq(conversations.id, conversationId), visibleConversations(member)))
    return row ? withoutCursor(row) : null
  }

  /**
   * Newest first, `limit` at a time; `beforeId` continues an older page. Caller checks visibility.
   * Ordered by when each message was written (created_at), not by when it was stored: chats
   * imported from the owner's WhatsApp Business app arrive later but carry their own time.
   */
  async messages(scope: MemberScope, conversationId: string, limit: number, beforeId?: number) {
    const rows = await scope.tx
      .select({
        id: messages.id,
        direction: messages.direction,
        author: messages.author,
        authorUserId: messages.authorUserId,
        type: messages.type,
        body: messages.body,
        templateId: messages.templateId,
        createdAt: messages.createdAt,
        clientMessageId: messages.clientMessageId,
        // Furthest status Meta reported; before that, failed (never reached Meta) or pending.
        // Looked up per message of the page through the (tenant, message, status) key: joining the
        // message_delivery_status view would sort every status of the company on each load. The outer
        // columns are qualified by hand: unqualified, they would be read from e itself.
        status: sql<DeliveryState | null>`case
          when ${messages.direction} = 'in' then null
          else coalesce(
            (select e.status from ${messageStatusEvents} e
              where e.tenant_id = ${messages}.tenant_id and e.wa_message_id = ${messages}.wa_message_id
              order by case e.status when 'failed' then 4 when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end desc
              limit 1),
            case when ${messages.sendError} is not null then 'failed' else 'pending' end)
          end`,
        // Our copy of its file, if it brought one (option B): never where it is, only how it is.
        mediaStatus: messageMedia.status,
        mediaFileName: messageMedia.fileName,
        mediaSizeBytes: messageMedia.sizeBytes,
        // Its file is already the receipt of an order («Registrar como pago» is not offered again).
        isPayment: sql<boolean>`${messages.waMediaId} is not null and exists (
          select 1 from ${mediaFiles} f
            join ${orderReceipts} r on r.tenant_id = f.tenant_id and r.media_id = f.id
            join ${orders} o on o.tenant_id = r.tenant_id and o.id = r.order_id and o.status <> 'cancelled'
          where f.tenant_id = ${messages}.tenant_id and f.wa_media_id = ${messages}.wa_media_id)`,
      })
      .from(messages)
      .leftJoin(messageMedia, and(eq(messageMedia.tenantId, messages.tenantId), eq(messageMedia.messageId, messages.id)))
      .where(
        and(
          eq(messages.tenantId, scope.tenantId),
          eq(messages.conversationId, conversationId),
          beforeId
            ? sql`(${messages.createdAt}, ${messages.id}) < (select b.created_at, b.id from ${messages} b where b.tenant_id = ${scope.tenantId} and b.id = ${beforeId})`
            : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit).map(({ mediaStatus, mediaFileName, mediaSizeBytes, ...message }) => ({
      ...message,
      media: mediaStatus ? { status: mediaStatus, fileName: mediaFileName, sizeBytes: mediaSizeBytes } : null,
    }))
    return { items: page, nextBeforeId: rows.length > limit ? (page.at(-1)?.id ?? null) : null }
  }
}

function viewFilter(view: InboxView, userId: string): SQL | undefined {
  switch (view) {
    case 'mine':
      return and(eq(conversations.status, 'open'), assignedTo(userId))
    case 'unassigned':
      return and(eq(conversations.status, 'open'), unassigned)
    case 'all':
      return undefined
  }
}

function withoutCursor<T extends { cursorAt: string }>({ cursorAt: _cursorAt, ...row }: T): Omit<T, 'cursorAt'> {
  return row
}
