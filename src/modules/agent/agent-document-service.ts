import { and, asc, count, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { AGENT_AREAS } from '../../db/schema/enums.ts'
import { agentDocuments } from '../../db/schema/index.ts'
import type { MemberScope } from '../access/member-scope.ts'
import type { Knowledge } from '../knowledge/knowledge.ts'

export class AgentDocumentNotFoundError extends Error {
  constructor() {
    super('Information sheet not found')
    this.name = 'AgentDocumentNotFoundError'
  }
}

export class AgentDocumentLimitError extends Error {
  constructor() {
    super('The company already has every information sheet it may have')
    this.name = 'AgentDocumentLimitError'
  }
}

/** One line: these go inside a list the model reads. */
const line = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1).max(max))

/** What a sheet may hold, with the limits and the suggestions of the knowledge folder. */
export function documentInputs({ platform, suggested }: Knowledge) {
  const limits = platform.settings.content
  const fields = {
    area: z.enum(AGENT_AREAS),
    title: line(limits.max_characters_per_title),
    summary: line(limits.max_characters_per_summary),
    body: z.string().trim().min(1).max(limits.max_characters_per_document),
    active: z.boolean().default(true),
    // Only to open the questions again as they were answered: the text is what the agent reads.
    answers: z
      .record(z.string().max(40), z.string().max(400))
      .refine((all) => Object.keys(all).length <= 20)
      .nullable()
      .default(null),
  }
  return {
    create: z
      .object({ ...fields, templateId: z.string().refine((id) => suggested.has(id)).nullable().default(null) })
      .refine((d) => d.templateId !== null || d.answers === null, { path: ['answers'] }),
    update: z.object(fields),
  }
}
export type NewDocument = z.output<ReturnType<typeof documentInputs>['create']>
export type DocumentUpdate = z.output<ReturnType<typeof documentInputs>['update']>

const columns = {
  id: agentDocuments.id,
  area: agentDocuments.area,
  title: agentDocuments.title,
  summary: agentDocuments.summary,
  body: agentDocuments.body,
  active: agentDocuments.active,
  templateId: agentDocuments.templateId,
  answers: agentDocuments.answers,
}

/** A company's information sheets: what its agent may tell anyone. Admins only (the routes check it). */
export class AgentDocumentService {
  constructor(private readonly maxDocuments: number) {}

  list(scope: MemberScope) {
    return scope.tx.select(columns).from(agentDocuments).where(eq(agentDocuments.tenantId, scope.tenantId)).orderBy(asc(agentDocuments.createdAt), asc(agentDocuments.id))
  }

  async create(scope: MemberScope, input: NewDocument) {
    const [existing] = await scope.tx.select({ total: count() }).from(agentDocuments).where(eq(agentDocuments.tenantId, scope.tenantId))
    if ((existing?.total ?? 0) >= this.maxDocuments) throw new AgentDocumentLimitError()
    const [row] = await scope.tx
      .insert(agentDocuments)
      .values({ tenantId: scope.tenantId, ...input })
      .returning(columns)
    return row!
  }

  /** The suggestion it came from never changes; a sheet of the company's own keeps no answers. */
  async update(scope: MemberScope, id: string, input: DocumentUpdate) {
    const { answers, ...fields } = input
    const [row] = await scope.tx
      .update(agentDocuments)
      .set({ ...fields, answers: sql`case when ${agentDocuments.templateId} is null then null else ${answers && JSON.stringify(answers)}::text::jsonb end`, updatedAt: sql`now()` })
      .where(and(eq(agentDocuments.tenantId, scope.tenantId), eq(agentDocuments.id, id)))
      .returning(columns)
    if (!row) throw new AgentDocumentNotFoundError()
    return row
  }

  async remove(scope: MemberScope, id: string) {
    const deleted = await scope.tx
      .delete(agentDocuments)
      .where(and(eq(agentDocuments.tenantId, scope.tenantId), eq(agentDocuments.id, id)))
      .returning({ id: agentDocuments.id })
    if (!deleted.length) throw new AgentDocumentNotFoundError()
  }
}
