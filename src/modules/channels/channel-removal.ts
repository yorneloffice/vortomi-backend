import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import {
  type ChatMediaKind,
  type ChatMediaStorage,
  channelAccounts,
  channelAppChecks,
  channelCredentials,
  contactStageEvents,
  contacts,
  conversations,
  invitations,
  membershipChannels,
  messageMedia,
  messages,
  notes,
  orders,
} from '../../db/schema/index.ts'
import type { MediaStores } from '../chat-media/media-archiver.ts'
import { ChannelNotFoundError } from '../team/channel-list.ts'
import type { WabaDirectory } from '../whatsapp/cloud-api.client.ts'
import type { ChannelCredentials } from './channel-credentials.ts'

/** What happens to the number's conversations: kept as history (recommended) or deleted for good. */
export const REMOVAL_HISTORY = ['keep', 'delete'] as const
export type RemovalHistory = (typeof REMOVAL_HISTORY)[number]

export const removalInput = z.object({
  history: z.enum(REMOVAL_HISTORY),
  // The number's last 4 digits, typed by the person: nobody takes a number out by mistake.
  lastDigits: z.string().trim().regex(/^\d{4}$/),
})
export type RemovalInput = z.infer<typeof removalInput>

export interface RemovalResult {
  history: RemovalHistory
  /** Meta no longer sends that account's events to us (false: another number still uses it, or Meta refused). */
  unsubscribed: boolean
}

/** Why the number cannot be taken out as asked. */
export class ChannelRemovalError extends Error {
  constructor(
    readonly code: 'channel_digits_mismatch' | 'channel_already_removed',
    readonly status: 409 | 422,
  ) {
    super(code === 'channel_digits_mismatch' ? 'The digits typed are not the end of that number' : 'That number was already taken out of Vortomi')
    this.name = 'ChannelRemovalError'
  }
}

interface Log {
  warn(obj: object, message: string): void
}

/** A copy of a chat file kept by us, to delete once the database no longer points at it. */
interface StoredFile {
  storage: ChatMediaStorage | null
  objectKey: string | null
  kind: ChatMediaKind
}

/** The last 4 digits of a number as shown ("+58 412-555-0100" → "0100"). */
export const lastDigitsOf = (displayNumber: string): string => displayNumber.replace(/\D/g, '').slice(-4)

/**
 * A company takes one of its numbers out of Vortomi (mockup web-54), from Canales y equipo or, for
 * it, our team from the console. Vortomi stops receiving and sending on it and forgets its token.
 *
 * - keep: the number stays as «Desconectado por la empresa», its conversations as read-only history;
 *   «Conectar con WhatsApp» with the same number brings it back with them (channel-signup-service).
 * - delete: its contacts, conversations, messages, notes and files are deleted; its orders stay,
 *   without their chat. The number itself is gone, free to be connected again here or elsewhere.
 *
 * The database changes first, in one transaction; only then is Meta told (our app stops receiving
 * that account, unless another number of the company uses it) and the files deleted. Neither can be
 * undone by a failure there: a refusal is logged and the number stays out.
 * Runs as the server: numbers, tokens and app checks are platform data. The caller proves the person
 * may do it (a company admin, or our team).
 */
export class ChannelRemovalService {
  constructor(
    private readonly db: Database,
    private readonly credentials: Pick<ChannelCredentials, 'accessTokenFor'>,
    private readonly waba: Pick<WabaDirectory, 'unsubscribeApp'>,
    private readonly stores: MediaStores,
    private readonly log: Log,
  ) {}

  async remove(tenantId: string, channelId: string, input: RemovalInput, removedBy: string): Promise<RemovalResult> {
    const channel = await this.channel(tenantId, channelId)
    if (lastDigitsOf(channel.displayNumber) !== input.lastDigits) throw new ChannelRemovalError('channel_digits_mismatch', 422)
    const alreadyOut = channel.statusReason === 'removed'
    // A number kept as history can still have it deleted later; keeping it twice means nothing.
    if (alreadyOut && input.history === 'keep') throw new ChannelRemovalError('channel_already_removed', 409)

    // Read before it is deleted: Meta is told only once our side is done.
    const token = alreadyOut ? null : await this.credentials.accessTokenFor(tenantId, channel.id).catch(() => null)
    const files = input.history === 'delete' ? await this.purge(tenantId, channel.id) : await this.retire(tenantId, channel.id, removedBy)
    const unsubscribed = token ? await this.unsubscribe(tenantId, channel.id, channel.wabaId, token) : false
    await this.deleteFiles(tenantId, channel.id, files)
    return { history: input.history, unsubscribed }
  }

  /** Out of Vortomi, conversations kept: no token, no app checks, nothing sent or received. */
  private async retire(tenantId: string, channelId: string, removedBy: string): Promise<StoredFile[]> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(channelAccounts)
        .set({ status: 'disconnected', statusReason: 'removed', statusChangedAt: sql`now()`, removedBy, tokenExpiresAt: null })
        .where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.id, channelId)))
      await tx.delete(channelCredentials).where(and(eq(channelCredentials.tenantId, tenantId), eq(channelCredentials.channelAccountId, channelId)))
      await tx.delete(channelAppChecks).where(eq(channelAppChecks.channelAccountId, channelId))
    })
    return []
  }

  /** Deletes the number and everything of its chats; returns the files to delete afterwards. */
  private purge(tenantId: string, channelId: string): Promise<StoredFile[]> {
    return this.db.transaction(async (tx) => {
      // Locks the number: a message arriving meanwhile waits for this, then finds no number.
      const [locked] = await tx
        .select({ id: channelAccounts.id })
        .from(channelAccounts)
        .where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.id, channelId)))
        .for('update')
      if (!locked) throw new ChannelNotFoundError()
      // The pipeline's history of these contacts may go too, in this transaction only (drizzle/0081).
      await tx.execute(sql`select set_config('app.channel_purge', 'on', true)`)

      const ofContacts = sql`select k.id from ${contacts} k where k.tenant_id = ${tenantId} and k.channel_account_id = ${channelId}`
      const ofConversations = sql`select c.id from ${conversations} c where c.tenant_id = ${tenantId} and c.contact_id in (${ofContacts})`

      const files = await tx
        .select({ storage: messageMedia.storage, objectKey: messageMedia.objectKey, kind: messageMedia.kind })
        .from(messageMedia)
        .innerJoin(messages, and(eq(messages.tenantId, messageMedia.tenantId), eq(messages.id, messageMedia.messageId)))
        .where(and(eq(messageMedia.tenantId, tenantId), eq(messageMedia.status, 'stored'), sql`${messages.conversationId} in (${ofConversations})`))

      // Orders are sales: they stay, without their chat.
      await tx.update(orders).set({ conversationId: null }).where(and(eq(orders.tenantId, tenantId), sql`${orders.conversationId} in (${ofConversations})`))
      await tx.delete(notes).where(and(eq(notes.tenantId, tenantId), sql`${notes.conversationId} in (${ofConversations})`))
      // Their message_media rows go with them; the files, after the commit.
      await tx.delete(messages).where(and(eq(messages.tenantId, tenantId), sql`${messages.conversationId} in (${ofConversations})`))
      // Who attended them goes with them (conversation_assignees cascades).
      await tx.delete(conversations).where(and(eq(conversations.tenantId, tenantId), sql`${conversations.contactId} in (${ofContacts})`))
      await tx.delete(contactStageEvents).where(and(eq(contactStageEvents.tenantId, tenantId), sql`${contactStageEvents.contactId} in (${ofContacts})`))
      // Their tags go with them (contact_tags cascades).
      await tx.delete(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.channelAccountId, channelId)))
      await tx.delete(membershipChannels).where(and(eq(membershipChannels.tenantId, tenantId), eq(membershipChannels.channelAccountId, channelId)))
      await tx
        .update(invitations)
        .set({ channelAccountIds: sql`array_remove(${invitations.channelAccountIds}, ${channelId}::uuid)` })
        .where(and(eq(invitations.tenantId, tenantId), sql`${channelId}::uuid = any(${invitations.channelAccountIds})`))
      // Its token and app checks go with it (both cascade).
      await tx.delete(channelAccounts).where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.id, channelId)))
      return files
    })
  }

  /** Our app stops receiving the account, unless another number of the company still uses it. */
  private async unsubscribe(tenantId: string, channelId: string, wabaId: string, token: string): Promise<boolean> {
    const [inUse] = await this.db
      .select({ id: channelAccounts.id })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.wabaId, wabaId), sql`${channelAccounts.statusReason} is distinct from 'removed'`))
      .limit(1)
    if (inUse) return false
    try {
      await this.waba.unsubscribeApp(wabaId, token)
      return true
    } catch (error) {
      // Meta's message only (WhatsAppApiError never carries the token).
      this.log.warn({ tenantId, channelId, reason: error instanceof Error ? error.message : 'unknown' }, 'Removed number: app could not be unsubscribed')
      return false
    }
  }

  /** Deletes the copies of the files; what a store refuses is logged (key count only) and left. */
  private async deleteFiles(tenantId: string, channelId: string, files: StoredFile[]): Promise<void> {
    const groups = new Map<string, { storage: ChatMediaStorage; kind: ChatMediaKind; keys: string[] }>()
    for (const file of files) {
      if (!file.storage || !file.objectKey) continue
      const id = `${file.storage}:${file.kind}`
      const group = groups.get(id) ?? { storage: file.storage, kind: file.kind, keys: [] }
      group.keys.push(file.objectKey)
      groups.set(id, group)
    }
    for (const { storage, kind, keys } of groups.values()) {
      const store = this.stores[storage]
      try {
        if (!store) throw new Error(`${storage} is not configured`)
        await store.remove(keys, kind)
      } catch (error) {
        this.log.warn({ tenantId, channelId, storage, kind, files: keys.length, reason: error instanceof Error ? error.message : 'unknown' }, 'Removed number: chat files could not be deleted')
      }
    }
  }

  private async channel(tenantId: string, channelId: string) {
    const [row] = await this.db
      .select({ id: channelAccounts.id, wabaId: channelAccounts.wabaId, displayNumber: channelAccounts.displayNumber, statusReason: channelAccounts.statusReason })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.tenantId, tenantId), eq(channelAccounts.id, channelId)))
    if (!row) throw new ChannelNotFoundError()
    return row
  }
}
