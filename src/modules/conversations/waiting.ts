import { type SQL, sql } from 'drizzle-orm'
import { agentSettings, conversationAssignees, conversations, messages, orderReceipts, orders } from '../../db/schema/index.ts'

/** Why a conversation is waiting for a person of the company. */
export type WaitingKind = 'payment' | 'handoff' | 'message'

export interface Waiting {
  kind: WaitingKind
  /** Since when: the payment, the hand-off or the message nobody answered. */
  since: string
  /** Someone of the company wrote to the customer after that (a payment still has to be reviewed). */
  answered: boolean
}

/** The agent had this long to answer; past it, a message without answer is a person's. */
const AGENT_TIME = sql`interval '2 minutes'`
/** Older than this, an unanswered message is history (chats brought from the owner's phone). */
const STILL_WAITING = sql`interval '7 days'`

/**
 * «Por atender»: what a conversation needs from a person now, or null. A payment to review first;
 * then what the agent passed on and nobody answered; then a message of the customer nobody answered
 * where the agent does not (assigned, turned off) or could not.
 */
export const waiting: SQL<Waiting | null> = sql<Waiting | null>`(
  select case
    when ${conversations.status} <> 'open' then null
    when pay.since is not null then json_build_object('kind', 'payment', 'since', pay.since, 'answered', coalesce(human.at > pay.since, false))
    when ${conversations.handoffReason} not in ('order_placed', 'payment_received') and asked.at is not null
      then json_build_object('kind', 'handoff', 'since', greatest(asked.at, ${conversations.handoffAt}), 'answered', false)
    when newest.direction = 'in' and newest.type not in ('reaction', 'sticker') and newest.at > now() - ${STILL_WAITING}
      and (newest.at < now() - ${AGENT_TIME} or not coalesce((select s.enabled from ${agentSettings} s where s.tenant_id = ${conversations.tenantId}), false)
        or exists (select 1 from ${conversationAssignees} a where a.tenant_id = ${conversations.tenantId} and a.conversation_id = ${conversations.id}))
      then json_build_object('kind', 'message', 'since', newest.at, 'answered', false)
  end
  from (select max(m.created_at) as at from ${messages} m
      where m.tenant_id = ${conversations.tenantId} and m.conversation_id = ${conversations.id} and m.author in ('staff', 'owner_app')) human
    cross join lateral (select min(m.created_at) as at from ${messages} m
      where m.tenant_id = ${conversations.tenantId} and m.conversation_id = ${conversations.id} and m.direction = 'in' and (human.at is null or m.created_at > human.at)) asked
    cross join lateral (select max(greatest(o.created_at, r.created_at)) as since from ${orders} o
      left join ${orderReceipts} r on r.tenant_id = o.tenant_id and r.order_id = o.id
      where o.tenant_id = ${conversations.tenantId} and o.conversation_id = ${conversations.id} and o.status = 'payment_review') pay
    left join lateral (select m.direction, m.type, m.created_at as at from ${messages} m
      where m.tenant_id = ${conversations.tenantId} and m.conversation_id = ${conversations.id}
      order by m.created_at desc, m.id desc limit 1) newest on true)`
