import { and, asc, desc, eq, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import type { Database } from '../../db/client.ts'
import type { HandoffReason } from '../../db/schema/enums.ts'
import { agentDocuments, agentSettings, agentUsage, conversationAssignees, conversations, exchangeRates, messages, tenantSettings, tenants } from '../../db/schema/index.ts'
import { humanPauseMs, pausedForPerson } from '../conversations/agent-handoff.ts'
import type { InboundTrigger } from '../messaging/away-reply.ts'
import { type BotDelivery, type BotDraft, type BotTarget, botMessageId, findTarget, storeBotText } from '../messaging/bot-delivery.ts'
import { isOpenAt } from '../messaging/business-hours.ts'
import { type TenantScope, withTenant } from '../tenancy/tenant-scope.ts'
import { type PromptFacts, orderLineText, systemPrompt } from './agent-prompt.ts'
import { historyText, mediaTurn } from './media-turn.ts'
import { type AgentCatalog, catalogRules, externalCatalog, inventoryCatalog } from './agent-catalog.ts'
import { promisesAnAnswer, saysOrderTaken } from './promise-check.ts'
import { type AgentIntent, type OrderDesk, agentTools, handOffTool } from './agent-tools.ts'
import { dayIn } from '../../shared/time-zone.ts'
import { OrderService } from '../orders/order-service.ts'
import { handedOffAreas, sheetsFor } from '../knowledge/company-content.ts'
import type { Platform } from '../knowledge/platform.ts'
import type { CatalogSources } from '../catalog-source/catalog-sources.ts'
import { DeliveryService } from '../delivery/delivery-service.ts'
import type { OrderQuote } from '../orders/order-quote.ts'
import { paymentMessage } from '../payment-methods/payment-message.ts'
import { PaymentMethodService } from '../payment-methods/payment-method-service.ts'
import type { ChatModel, ChatRequest, ChatTurn } from './chat-model.ts'

/** What the agent thinks with: a language model and the platform's knowledge. It cannot answer without both. */
export interface AgentBrain {
  model: ChatModel
  /** Whether some model is on now (the console can turn them all off); left out, it always is. */
  ready?: () => Promise<boolean>
  platform: Platform
}

export interface SalesAgentOptions {
  /** Answers per company and month; past it, conversations go to a person. */
  monthlyCap: number
  /** Waits this long after a customer message, so several quick messages get one answer. */
  debounceMs: number
  log: Pick<FastifyBaseLogger, 'error' | 'warn'>
  /** Companies whose catalog lives in their own system; without it, every company uses its inventory. */
  catalogs?: Pick<CatalogSources, 'lookup'>
  now?: () => Date
}

/** Everything one answer needs, read in one transaction; null when the agent must stay quiet. */
interface Context {
  facts: PromptFacts
  history: ChatTurn[]
  /** What the customer wrote since the business last answered: searched in the catalog before asking. */
  customerText: string
  target: BotTarget
  /** The customer message being answered: the answer's id comes from it. */
  waMessageId: string
  /** With its own catalog system: price in bolívares at that system's rate (else at facts.bsPerUsd). */
  useSystemRate: boolean
  /** An order the agent took is in progress: it only tells how it is going (no catalog, no new orders). */
  followUp: boolean
  /** The customer sent only a file (fixed line, then a person) or only stickers (no answer); null: the model answers. */
  media: ReturnType<typeof mediaTurn>
}

/**
 * The sales agent: while a company keeps it on, it answers its customers by itself. It reads
 * that conversation and the company's public data only, looks products up, and passes the chat to
 * a person when the customer wants to buy, asks for one, or it does not know. It stays quiet where
 * a person is in charge: assigned conversations, a recent team message, or a pending hand-off. While
 * an order it took is in progress it only tells how that order is going and passes anything else on.
 */
export class SalesAgent {
  private readonly timers = new Map<string, { tenantId: string; timer: ReturnType<typeof setTimeout> }>()
  /** One answer at a time per conversation; a message that arrives meanwhile is answered right after. */
  private readonly running = new Map<string, Promise<void>>()
  private readonly again = new Set<string>()
  private readonly now: () => Date

  constructor(
    private readonly db: Database,
    private readonly delivery: BotDelivery,
    private readonly brain: AgentBrain | null,
    private readonly options: SalesAgentOptions,
  ) {
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Whether this company's agent answers now. If so it takes the message (answering a moment
   * later) and nothing else replies automatically; if not, the away message may.
   */
  async takes(tenantId: string, trigger: InboundTrigger): Promise<boolean> {
    if (!this.brain || !(await isReady(this.brain))) return false
    const on = await withTenant(this.db, tenantId, (scope) => this.isOn(scope, trigger.timestamp))
    if (!on) return false
    if (this.now().getTime() - trigger.timestamp.getTime() <= freshMs(this.brain.platform)) this.schedule(tenantId, trigger.conversationId)
    return true
  }

  /** Answers the conversation now, if it still should. Never throws: a failure goes to a person. */
  async answer(tenantId: string, conversationId: string): Promise<void> {
    if (!this.brain) return
    const { model, platform } = this.brain
    try {
      // Turned off while this message waited: it stays for the team, as any other from now on.
      if (!(await isReady(this.brain))) return
      const context = await withTenant(this.db, tenantId, (scope) => this.context(scope, platform, conversationId))
      if (!context) return
      if (context.media === 'silent') return
      if (context.media) {
        await this.acknowledgeFile(tenantId, conversationId, context, context.media.reply)
        return
      }
      // The customer sees "escribiendo…" while the model works (the free tier takes 20-30 s).
      void this.delivery.showTyping(tenantId, context.target, context.waMessageId)
      const intent: AgentIntent = { handoff: null, placed: null }
      const reply = await model.reply(
        context.followUp
          ? { system: systemPrompt(platform, context.facts), history: context.history, tools: [handOffTool(platform.actions.hand_off_to_person, intent, { areasHandedOff: handedOffAreas(platform, context.facts.content).size > 0 })] }
          : await this.sellingRequest(platform, tenantId, conversationId, context, intent),
      )
      if (reply.failedBefore) this.options.log.warn({ tenantId, conversationId, failed: reply.failedBefore.map(({ name, error }) => ({ name, error: error instanceof Error ? error.message : String(error) })) }, 'The sales agent answered with a backup model')
      // A just-placed order is answered with one message the server writes: how to pay it.
      // Product questions while the company's system cannot be read: always the same short line.
      const body = (intent.placed && paymentBody(intent.placed.quote)) || (intent.handoff === 'catalog_unavailable' ? platform.phrases['catalog.cannot_be_read'] : reply.text)
      const draft = await withTenant(this.db, tenantId, async (scope) => {
        await this.count(scope, reply.usage)
        // The customer wrote again while the model was thinking: this answer missed that message, so
        // it is dropped and the conversation is answered again with everything (never two answers).
        // An order just placed or a hand-off already happened, so those always go out.
        if (!intent.placed && !intent.handoff && (await this.latestInbound(scope, conversationId)) !== context.waMessageId) return null
        const answer = await this.store(scope, context.target, conversationId, botMessageId('sales-agent', context.waMessageId), body)
        const reason = intent.handoff ?? (leavesThemWaiting(reply.text, context.followUp) ? 'agent_unsure' : null)
        if (reason) await this.handOff(scope, conversationId, reason)
        else await this.clearAgentError(scope, conversationId)
        return answer
      })
      if (draft) await this.delivery.deliver(tenantId, draft)
    } catch (error) {
      this.options.log.error({ err: error, tenantId, conversationId }, 'Sales agent failed; passed to a person')
      await withTenant(this.db, tenantId, (scope) => this.handOff(scope, conversationId, 'agent_error')).catch(() => undefined)
    }
  }

  /** The full agent: the catalog searched beforehand, and orders it may quote and save. */
  private async sellingRequest(platform: Platform, tenantId: string, conversationId: string, context: Context, intent: AgentIntent): Promise<ChatRequest> {
    const handedOff = handedOffAreas(platform, context.facts.content)
    const own = { sheets: sheetsFor(platform, context.facts.content), areasHandedOff: handedOff.size > 0 }
    // A person of the company attends the sales: no catalog and no orders, whatever the model decides.
    if (handedOff.has('sales')) {
      return { system: systemPrompt(platform, context.facts), history: context.history, tools: agentTools(platform.actions, intent, { ...own, catalog: null, desk: null }) }
    }
    // Searching first usually saves the model a second round trip (one call instead of two).
    const catalog = await this.catalogFor(platform, tenantId, context.facts.bsPerUsd, context.useSystemRate)
    const found = await catalog.forPrompt(context.customerText)
    // A confirmed order is saved in its own transaction, once per customer message.
    const desk: OrderDesk | null = context.facts.delivery
      ? {
          terms: { delivery: context.facts.delivery, paymentMethods: context.facts.paymentMethods ?? [] },
          place: (quote) => withTenant(this.db, tenantId, (scope) => new OrderService().place(scope, conversationId, `agent:${context.waMessageId}`, quote)),
        }
      : null
    return {
      system: systemPrompt(platform, {
        ...context.facts,
        bsPerUsd: catalog.bsPerUsd,
        catalog: found.products.length || found.note ? JSON.stringify(found) : undefined,
        catalogUnavailable: found.unavailable === true,
      }),
      history: context.history,
      tools: agentTools(platform.actions, intent, { ...own, catalog, desk, catalogDown: found.unavailable === true }),
    }
  }

  /**
   * The company's own system when it has one connected, priced at its rate or the company's one
   * («Usar la tasa de mi sistema»); Vortomi's inventory otherwise.
   */
  private async catalogFor(platform: Platform, tenantId: string, companyRate: string | null, useSystemRate: boolean): Promise<AgentCatalog> {
    const rules = catalogRules(platform)
    const lookup = (await this.options.catalogs?.lookup(tenantId)) ?? { source: 'inventory' as const }
    if (lookup.source === 'inventory') return inventoryCatalog(rules, this.db, tenantId, companyRate)
    // A system without a rate of its own is priced at the company's, whatever that switch says.
    const ownRate = useSystemRate && (lookup.catalog === null || lookup.catalog.bsPerUsd !== null)
    return externalCatalog(rules, lookup.catalog, ownRate ? { from: 'system' } : { from: 'company', bsPerUsd: companyRate })
  }

  /**
   * After a restart (a deploy): the customer messages of the last minutes that got no answer are
   * answered now. The waiting time before answering lives in memory, so a restart would lose them.
   */
  async resumePending(): Promise<number> {
    if (!this.brain) return 0
    const since = new Date(this.now().getTime() - freshMs(this.brain.platform))
    const result = await this.db.execute(sql`
      select distinct m.tenant_id, m.conversation_id
      from ${messages} m
      join ${tenants} t on t.id = m.tenant_id and t.status = 'active'
      where m.direction = 'in' and m.created_at > ${since.toISOString()}::timestamptz
        and not exists (
          select 1 from ${messages} later
          where later.tenant_id = m.tenant_id and later.conversation_id = m.conversation_id and later.id > m.id
        )`)
    // postgres-js answers the rows; PGlite (tests) an object with them.
    const waiting = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { tenant_id: string; conversation_id: string }[]
    let resumed = 0
    for (const row of waiting) {
      const on = await withTenant(this.db, row.tenant_id, (scope) => this.isOn(scope, this.now()))
      if (!on) continue
      this.schedule(row.tenant_id, row.conversation_id)
      resumed++
    }
    return resumed
  }

  /**
   * Before the server stops: whatever was waiting is answered now, and the answers on their way get
   * up to `timeoutMs` to finish (Gemini can take 20-30 s), so a deploy does not leave customers unanswered.
   */
  async drain(timeoutMs: number): Promise<void> {
    for (const [conversationId, { tenantId, timer }] of this.timers) {
      clearTimeout(timer)
      this.timers.delete(conversationId)
      this.run(tenantId, conversationId)
    }
    let expired = false
    const deadline = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()).then(() => {
      expired = true
    })
    while (this.running.size && !expired) await Promise.race([Promise.all(this.running.values()), deadline])
  }

  private schedule(tenantId: string, conversationId: string): void {
    clearTimeout(this.timers.get(conversationId)?.timer)
    const timer = setTimeout(() => {
      this.timers.delete(conversationId)
      this.run(tenantId, conversationId)
    }, this.options.debounceMs)
    this.timers.set(conversationId, { tenantId, timer })
  }

  /** Answers now, unless an answer is already on its way there: then once more right after it. */
  private run(tenantId: string, conversationId: string): void {
    if (this.running.has(conversationId)) {
      this.again.add(conversationId)
      return
    }
    const job = this.answer(tenantId, conversationId).finally(() => {
      this.running.delete(conversationId)
      if (this.again.delete(conversationId)) this.run(tenantId, conversationId)
    })
    this.running.set(conversationId, job)
  }

  /** The newest customer message of the conversation (its WhatsApp id). */
  private async latestInbound(scope: TenantScope, conversationId: string): Promise<string | null> {
    const [row] = await scope.tx
      .select({ waMessageId: messages.waMessageId })
      .from(messages)
      .where(and(eq(messages.tenantId, scope.tenantId), eq(messages.conversationId, conversationId), eq(messages.direction, 'in')))
      .orderBy(desc(messages.id))
      .limit(1)
    return row?.waMessageId ?? null
  }

  /** Answering again ends a hand-off that only happened because the model failed for a moment. */
  private async clearAgentError(scope: TenantScope, conversationId: string): Promise<void> {
    await scope.tx
      .update(conversations)
      .set({ handoffAt: null, handoffReason: null })
      .where(and(eq(conversations.tenantId, scope.tenantId), eq(conversations.id, conversationId), eq(conversations.handoffReason, 'agent_error')))
  }

  private async isOn(scope: TenantScope, at: Date): Promise<boolean> {
    const [row] = await scope.tx
      .select({ enabled: agentSettings.enabled, schedule: agentSettings.schedule, hours: tenantSettings.businessHours, timezone: tenants.timezone })
      .from(agentSettings)
      .innerJoin(tenants, eq(tenants.id, agentSettings.tenantId))
      .leftJoin(tenantSettings, eq(tenantSettings.tenantId, agentSettings.tenantId))
      .where(eq(agentSettings.tenantId, scope.tenantId))
    if (!row?.enabled) return false
    return row.schedule === 'always' || !isOpenAt(row.hours ?? [], at, row.timezone)
  }

  private async context(scope: TenantScope, platform: Platform, conversationId: string): Promise<Context | null> {
    const { tx, tenantId } = scope
    const [conversation] = await tx
      .select({ handoffReason: conversations.handoffReason, handoffAt: conversations.handoffAt, status: conversations.status, agentPausedUntil: conversations.agentPausedUntil })
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
    if (!conversation || conversation.status !== 'open') return null
    // Someone of the company is answering (panel or the owner's phone): theirs for now.
    if (pausedForPerson(conversation.agentPausedUntil, this.now())) return null
    // Handed off for an order it took, it still tells how the order is going; for anything else it is
    // quiet. A hand-off because the model failed for a moment is retried when the customer writes again.
    const followUp = conversation.handoffReason === 'order_placed'
    const retrying = conversation.handoffReason === 'agent_error'
    if (conversation.handoffReason && !followUp && !retrying) return null
    const [assigned] = await tx
      .select({ userId: conversationAssignees.userId })
      .from(conversationAssignees)
      .where(and(eq(conversationAssignees.tenantId, tenantId), eq(conversationAssignees.conversationId, conversationId)))
      .limit(1)
    if (assigned) return null

    const recent = await tx
      .select({ direction: messages.direction, author: messages.author, type: messages.type, body: messages.body, waMessageId: messages.waMessageId, createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId)))
      .orderBy(desc(messages.id))
      .limit(platform.settings.conversation.history_messages)
    const last = recent[0]
    // Only a customer message waiting for an answer; and never over a person who just wrote.
    if (!last || last.direction !== 'in' || !last.waMessageId) return null
    if (retrying && (!conversation.handoffAt || last.createdAt <= conversation.handoffAt)) return null
    // Also by the messages themselves (the pause covers it; this covers messages from before it existed).
    const teamSince = new Date(this.now().getTime() - (await humanPauseMs(scope)))
    if (recent.some((m) => m.author === 'staff' && m.createdAt > teamSince)) return null

    const [usage] = await tx
      .select({ replies: agentUsage.replies })
      .from(agentUsage)
      .where(and(eq(agentUsage.tenantId, tenantId), eq(agentUsage.month, monthOf(this.now()))))
    if ((usage?.replies ?? 0) >= this.options.monthlyCap) {
      await this.handOff(scope, conversationId, 'limit_reached')
      return null
    }

    const [company] = await tx
      .select({ name: tenants.name, timezone: tenants.timezone, hours: tenantSettings.businessHours, useSystemRate: tenantSettings.useSystemRate, assistantName: agentSettings.assistantName, tone: agentSettings.tone, businessType: tenants.businessType, facts: agentSettings.facts, areaModes: agentSettings.areaModes, ruleChoices: agentSettings.ruleChoices })
      .from(tenants)
      .innerJoin(agentSettings, eq(agentSettings.tenantId, tenants.id))
      .leftJoin(tenantSettings, eq(tenantSettings.tenantId, tenants.id))
      .where(eq(tenants.id, tenantId))
    if (!company) return null
    const documents = await tx
      .select({ area: agentDocuments.area, title: agentDocuments.title, summary: agentDocuments.summary, body: agentDocuments.body })
      .from(agentDocuments)
      .where(and(eq(agentDocuments.tenantId, tenantId), eq(agentDocuments.active, true)))
      .orderBy(asc(agentDocuments.createdAt), asc(agentDocuments.id))
    const [rate] = await tx
      .select({ rate: exchangeRates.rate })
      .from(exchangeRates)
      .where(eq(exchangeRates.tenantId, tenantId))
      .orderBy(desc(exchangeRates.createdAt))
      .limit(1)
    const target = await findTarget(tx, tenantId, conversationId, true)
    if (!target) return null
    const hours = company.hours ?? []
    const firstAnswered = recent.findIndex((m) => m.direction === 'out')
    return {
      facts: {
        companyName: company.name,
        assistantName: company.assistantName,
        tone: company.tone,
        content: { businessType: company.businessType, facts: company.facts, areaModes: company.areaModes, ruleChoices: company.ruleChoices, documents },
        hours,
        openNow: isOpenAt(hours, this.now(), company.timezone),
        bsPerUsd: rate ? Number(rate.rate).toFixed(2) : null,
        firstReply: firstAnswered < 0,
        delivery: await new DeliveryService().view(scope),
        paymentMethods: await new PaymentMethodService().list(scope, { visibleOnly: true }),
        orders: (await new OrderService().recentFor(scope, conversationId)).map((o) => ({
          status: o.status,
          fulfillment: o.fulfillment,
          items: o.lines.map(orderLineText).join(', '),
          placedOn: dayIn(o.createdAt, company.timezone),
        })),
        followUp,
      },
      history: [...recent].reverse().map((m) => ({ from: m.direction === 'in' ? 'customer' : 'business', text: historyText(m.type, m.body) })),
      customerText: (firstAnswered < 0 ? recent : recent.slice(0, firstAnswered)).map((m) => m.body ?? '').join(' '),
      target,
      waMessageId: last.waMessageId,
      useSystemRate: company.useSystemRate ?? true,
      followUp,
      media: mediaTurn(platform.phrases, firstAnswered < 0 ? recent : recent.slice(0, firstAnswered), isOpenAt(hours, this.now(), company.timezone)),
    }
  }

  /** A file the agent cannot see or hear: the fixed line of its kind, then a person takes the conversation. */
  private async acknowledgeFile(tenantId: string, conversationId: string, context: Context, body: string): Promise<void> {
    const draft = await withTenant(this.db, tenantId, async (scope) => {
      const answer = await this.store(scope, context.target, conversationId, botMessageId('sales-agent', context.waMessageId), body)
      await this.handOff(scope, conversationId, 'media_received')
      return answer
    })
    if (draft) await this.delivery.deliver(tenantId, draft)
  }

  private async store(scope: TenantScope, target: BotTarget, conversationId: string, clientMessageId: string, body: string): Promise<BotDraft | null> {
    const messageId = await storeBotText(scope.tx, scope.tenantId, conversationId, clientMessageId, body)
    return messageId === null ? null : { messageId, ...target, body }
  }

  /** Keeps the first reason, except an order's follow-up: anything past it goes fully to a person. */
  private async handOff(scope: TenantScope, conversationId: string, reason: HandoffReason): Promise<void> {
    await scope.tx
      .update(conversations)
      .set({ handoffAt: sql`now()`, handoffReason: reason })
      .where(
        and(
          eq(conversations.tenantId, scope.tenantId),
          eq(conversations.id, conversationId),
          sql`(${conversations.handoffAt} is null or ${conversations.handoffReason} = 'order_placed')`,
        ),
      )
  }

  private async count(scope: TenantScope, usage: { inputTokens: number; outputTokens: number }): Promise<void> {
    await scope.tx
      .insert(agentUsage)
      .values({ tenantId: scope.tenantId, month: monthOf(this.now()), replies: 1, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
      .onConflictDoUpdate({
        target: [agentUsage.tenantId, agentUsage.month],
        set: {
          replies: sql`${agentUsage.replies} + 1`,
          inputTokens: sql`${agentUsage.inputTokens} + ${usage.inputTokens}`,
          outputTokens: sql`${agentUsage.outputTokens} + ${usage.outputTokens}`,
        },
      })
  }
}

/** A message stored later than this (recovered after an outage) gets no automatic answer. */
const freshMs = ({ settings }: Platform) => settings.conversation.ignore_messages_older_than_minutes * 60_000

const isReady = async (brain: AgentBrain): Promise<boolean> => !brain.ready || (await brain.ready())

/**
 * The model promised an answer without passing the chat, or said an order was taken without saving
 * it: a person has to know. While an order is in progress, saying it is confirmed is simply true.
 */
const leavesThemWaiting = (reply: string, orderInProgress: boolean): boolean => promisesAnAnswer(reply) || (!orderInProgress && saysOrderTaken(reply))

/** The payment message of a placed order; null when it has no method (the model's own words go). */
function paymentBody(quote: OrderQuote): string | null {
  if (!quote.paymentMethod) return null
  return paymentMessage(quote.paymentMethod, {
    customerName: quote.request.customerName,
    totalCents: quote.subtotalCents + (quote.deliveryCents ?? 0),
    deliveryPending: quote.request.fulfillment === 'delivery' && quote.deliveryCents === null,
    bsPerUsd: quote.bsPerUsd,
  })
}

/** First day of the month in UTC, the key of agent_usage. */
export const monthOf = (at: Date) => `${at.toISOString().slice(0, 7)}-01`
