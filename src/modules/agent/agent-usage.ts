import { sql } from 'drizzle-orm'
import { agentUsage } from '../../db/schema/index.ts'
import type { TenantScope } from '../tenancy/tenant-scope.ts'

/** First day of the month in UTC, the key of agent_usage. */
export const monthOf = (at: Date) => `${at.toISOString().slice(0, 7)}-01`

/** Adds what a company used of the models this month: `replies` is 0 for work the customer never reads. */
export async function recordUsage(scope: TenantScope, at: Date, usage: { inputTokens: number; outputTokens: number }, replies = 1): Promise<void> {
  await scope.tx
    .insert(agentUsage)
    .values({ tenantId: scope.tenantId, month: monthOf(at), replies, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
    .onConflictDoUpdate({
      target: [agentUsage.tenantId, agentUsage.month],
      set: {
        replies: sql`${agentUsage.replies} + ${replies}`,
        inputTokens: sql`${agentUsage.inputTokens} + ${usage.inputTokens}`,
        outputTokens: sql`${agentUsage.outputTokens} + ${usage.outputTokens}`,
      },
    })
}
