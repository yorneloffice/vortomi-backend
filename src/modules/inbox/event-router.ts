import type { Database } from '../../db/client.ts'
import { ChannelStatusService } from '../channels/channel-status.ts'
import type { IngestService } from '../conversations/ingest.service.ts'
import type { MessageStatusService } from '../conversations/message-status.service.ts'
import { OwnerAppIngest } from '../conversations/owner-app-ingest.ts'
import type { AutoResponder } from '../messaging/auto-responder.ts'
import type { TemplateService } from '../templates/template-service.ts'
import type { ChannelDirectory } from '../tenancy/channel-directory.ts'
import { withTenant } from '../tenancy/tenant-scope.ts'
import type { AccountUpdateEvent, NumberEvent, TemplateCategoryEvent, TemplateStatusEvent, WhatsAppEvent } from '../whatsapp/events.ts'
import type { EventOutcome, WhatsAppEventHandler } from './webhook-processor.ts'

/**
 * Routes each event to the company that owns it and hands it to the service that owns
 * the event kind, inside that company's scope. Message events are routed by their
 * number (phone_number_id); template events by their WhatsApp Business Account.
 * One webhook can carry events of several numbers: each one is routed on its own.
 */
export class EventRouter implements WhatsAppEventHandler {
  constructor(
    private readonly db: Database,
    private readonly channels: ChannelDirectory,
    private readonly ingest: IngestService,
    private readonly statuses: MessageStatusService,
    private readonly templates: Pick<TemplateService, 'applyStatus' | 'applyCategory'>,
    // Optional so tests about routing need no Meta double; main.ts always passes it.
    private readonly autoReply: Pick<AutoResponder, 'afterInbound'> | null = null,
    // What the owner does on the WhatsApp Business app of a coexistence number.
    private readonly ownerApp = new OwnerAppIngest(),
    // Disconnections, bans and restrictions of a company's WhatsApp account.
    private readonly channelStatus = new ChannelStatusService(db),
  ) {}

  handle(event: WhatsAppEvent): Promise<EventOutcome> {
    if (event.kind === 'template_status' || event.kind === 'template_category') return this.handleTemplate(event)
    if (event.kind === 'account_update') return this.handleAccount(event)
    return this.handleNumberEvent(event)
  }

  private async handleAccount(event: AccountUpdateEvent): Promise<EventOutcome> {
    const tenantId = await this.channels.resolveWaba(event.wabaId)
    if (!tenantId) return 'unroutable'
    await this.channelStatus.apply(tenantId, event)
    return 'handled'
  }

  private async handleNumberEvent(event: NumberEvent): Promise<EventOutcome> {
    const route = await this.channels.resolve(event.phoneNumberId)
    // No company owns this number: set it aside. Guessing would be a data leak.
    if (!route) return 'unroutable'
    // Its company took it out of Vortomi: nothing more is recorded on it (and nothing to warn about).
    if (route.removed) return 'handled'

    const inbound = await withTenant(this.db, route.tenantId, async (scope) => {
      switch (event.kind) {
        case 'inbound_message':
          return this.ingest.recordInbound(scope, route.channelAccountId, event)
        case 'status_update':
          await this.statuses.record(scope, event)
          return null
        // Records only: the owner's own messages and past chats never trigger an answer.
        case 'owner_echo':
          await this.ownerApp.recordEcho(scope, route.channelAccountId, event)
          return null
        case 'history_chunk':
          await this.ownerApp.recordHistory(scope, route.channelAccountId, event)
          return null
        case 'history_media':
          await this.ownerApp.recordHistoryMedia(scope, route.channelAccountId, event)
          return null
        case 'contact_sync':
          await this.ownerApp.applyContacts(scope, route.channelAccountId, event)
          return null
      }
    })
    // After the commit: the customer's message is stored whatever happens with the answer.
    if (inbound?.isNew && event.kind === 'inbound_message') {
      await this.autoReply?.afterInbound(route.tenantId, {
        conversationId: inbound.conversationId,
        waMessageId: event.waMessageId,
        timestamp: event.timestamp,
        type: event.type,
        waMediaId: event.waMediaId,
      })
    }
    return 'handled'
  }

  private async handleTemplate(event: TemplateStatusEvent | TemplateCategoryEvent): Promise<EventOutcome> {
    const tenantId = await this.channels.resolveWaba(event.wabaId)
    if (!tenantId) return 'unroutable'
    await withTenant(this.db, tenantId, (scope) =>
      event.kind === 'template_status' ? this.templates.applyStatus(scope, event) : this.templates.applyCategory(scope, event),
    )
    return 'handled'
  }
}
