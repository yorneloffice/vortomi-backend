import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database, Executor } from '../../db/client.ts'
import { FREE_PLAN_DEFAULTS, companyTrials, platformSettings } from '../../db/schema/index.ts'
import { caracasToday, freePlanEndsOn, trialOver } from './subscription-rules.ts'

export const freePlanInput = z.object({
  /** Off: a new company gets no free plan and chooses one of Vortomi's. */
  enabled: z.boolean(),
  name: z.string().trim().min(2).max(60),
  /** How many days it lasts, the first one included; null: it never ends. */
  days: z.number().int().min(1).max(365).nullable(),
  benefits: z.array(z.string().trim().min(1).max(120)).max(12),
})
/** The free plan every new company gets (console → Suscripciones → Planes, mockup web-57). */
export type FreePlanSettings = z.infer<typeof freePlanInput>

/** A company's own free plan, as it was when it got it: a later change of the settings never reaches it. */
export interface CompanyFreePlan {
  name: string
  days: number | null
  benefits: string[]
  /** Its last day; null while it waits for the first number, or when it never ends (`days` null). */
  endsOn: string | null
}

export class FreePlanService {
  constructor(private readonly db: Database) {}

  settings(): Promise<FreePlanSettings> {
    return freePlanSettings(this.db)
  }

  async save(input: FreePlanSettings): Promise<FreePlanSettings> {
    const values = { freePlanEnabled: input.enabled, freePlanName: input.name, freePlanDays: input.days, freePlanBenefits: input.benefits }
    await this.db
      .insert(platformSettings)
      .values({ id: true, ...values })
      .onConflictDoUpdate({ target: platformSettings.id, set: { ...values, updatedAt: sql`now()` } })
    return this.settings()
  }
}

async function freePlanSettings(executor: Executor): Promise<FreePlanSettings> {
  const [row] = await executor
    .select({
      enabled: platformSettings.freePlanEnabled,
      name: platformSettings.freePlanName,
      days: platformSettings.freePlanDays,
      benefits: platformSettings.freePlanBenefits,
    })
    .from(platformSettings)
  return row ?? { enabled: true, ...FREE_PLAN_DEFAULTS, benefits: [...FREE_PLAN_DEFAULTS.benefits] }
}

/** A company that goes live gets today's free plan, once: live again later, it keeps the one it had. */
export async function grantFreePlan(executor: Executor, tenantId: string): Promise<void> {
  const { enabled, name, days, benefits } = await freePlanSettings(executor)
  if (!enabled) return
  await executor.insert(companyTrials).values({ tenantId, planName: name, days, benefits }).onConflictDoNothing()
}

/** Its days count from the first number it connects, never before and never again. */
export async function startFreePlan(executor: Executor, tenantId: string, today = caracasToday()): Promise<void> {
  await grantFreePlan(executor, tenantId)
  const waiting = and(eq(companyTrials.tenantId, tenantId), isNull(companyTrials.endsOn), isNotNull(companyTrials.days))
  const [plan] = await executor.select({ days: companyTrials.days }).from(companyTrials).where(waiting)
  if (plan?.days) await executor.update(companyTrials).set({ endsOn: freePlanEndsOn(today, plan.days) }).where(waiting)
}

/** Read with any executor: the company's own transaction may read its row (migration 0077). */
export async function freePlanOf(executor: Executor, tenantId: string): Promise<CompanyFreePlan | null> {
  const [row] = await executor
    .select({ name: companyTrials.planName, days: companyTrials.days, benefits: companyTrials.benefits, endsOn: companyTrials.endsOn })
    .from(companyTrials)
    .where(eq(companyTrials.tenantId, tenantId))
  return row ?? null
}

/** Whether its days are gone; one still waiting for a number, or with no end, is never over. */
export const freePlanOver = (plan: Pick<CompanyFreePlan, 'endsOn'>, today: string): boolean => plan.endsOn !== null && trialOver(plan.endsOn, today)
