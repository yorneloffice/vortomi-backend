import { z } from 'zod'
import { AGENT_AREAS } from '../../db/schema/enums.ts'
import { KnowledgeError, readKnowledgeFile } from './knowledge-error.ts'
import { placeholdersOf } from './placeholders.ts'
import { code, text } from './platform.schema.ts'

// knowledge/business-types/*.json: the information sheets we suggest to each kind of business, with
// the questions that write them. A start, never a limit: the company changes or ignores them.

const slug = z.string().regex(/^[a-z][a-z0-9-]*$/, 'use lowercase letters, numbers and "-"')
const answer = z.string().regex(/^[a-z0-9_]+$/, 'use lowercase letters, numbers and "_"')

const question = {
  id: code,
  label: text,
  hint: text.optional(),
  /** Asked only while another question has one of these answers, and written inside its sentence. */
  detail_of: z.strictObject({ question: code, values: z.array(answer).min(1) }).optional(),
}
const choice = z.strictObject({
  ...question,
  kind: z.literal('choice'),
  show: z.enum(['list', 'menu']),
  options: z.array(z.strictObject({ value: answer, label: text, text })).min(2),
})
const written = z.strictObject({ ...question, kind: z.literal('text'), placeholder: text, max_length: z.number().int().positive(), text })

const sheet = z.strictObject({
  id: slug,
  area: z.enum(AGENT_AREAS),
  title: text.max(80),
  summary: text.max(200),
  questions: z.array(z.discriminatedUnion('kind', [choice, written])).min(1),
})
export type SuggestedSheet = z.output<typeof sheet>

const commonFile = z.strictObject({ documents: z.array(sheet) })
const typeFile = z.strictObject({ code, common_documents: z.array(slug), documents: z.array(sheet) })

/** The types with a file of their own; every other one takes the general file. */
const OWN_FILES = ['food', 'auto-parts', 'apparel']
const GENERAL_FILE = 'other'

export interface SuggestedSheets {
  /** What a company of this type is offered. */
  forType(businessType: string): readonly SuggestedSheet[]
  /** Whether any type has it: a company keeps its sheets when its type changes. */
  has(id: string): boolean
}

/** Reads and checks the suggestions of every business type; throws a KnowledgeError. */
export function loadSuggestedSheets(knowledgeDir: string): SuggestedSheets {
  const common = new Map(checked('common.json', readKnowledgeFile(knowledgeDir, 'business-types/common.json', commonFile).documents).map((s) => [s.id, s]))
  const byType = new Map<string, readonly SuggestedSheet[]>()
  const ids = new Set(common.keys())
  for (const name of [...OWN_FILES, GENERAL_FILE]) {
    const file = `${name}.json`
    const type = readKnowledgeFile(knowledgeDir, `business-types/${file}`, typeFile)
    const shared = type.common_documents.map((id) => common.get(id) ?? fail(file, `the common sheet "${id}" does not exist`))
    const sheets = [...type.documents, ...shared]
    checked(file, sheets)
    for (const { id } of type.documents) {
      if (ids.has(id)) fail(file, `the sheet "${id}" already exists in another file`)
      ids.add(id)
    }
    byType.set(type.code, sheets)
  }
  const general = byType.get('other') ?? fail(`${GENERAL_FILE}.json`, 'its code must be "other"')
  return { forType: (businessType) => byType.get(businessType) ?? general, has: (id) => ids.has(id) }
}

function fail(file: string, detail: string): never {
  throw new KnowledgeError(`business-types/${file}`, detail)
}

function checked(file: string, sheets: readonly SuggestedSheet[]): readonly SuggestedSheet[] {
  if (new Set(sheets.map((s) => s.id)).size !== sheets.length) fail(file, 'a sheet appears twice')
  for (const { id, questions } of sheets) {
    if (new Set(questions.map((q) => q.id)).size !== questions.length) fail(file, `"${id}" has a question twice`)
    for (const q of questions) {
      const texts = q.kind === 'choice' ? q.options.map((o) => o.text) : [q.text]
      const allowed = q.kind === 'choice' ? [] : ['value']
      const unknown = texts.flatMap(placeholdersOf).find((name) => !allowed.includes(name))
      if (unknown) fail(file, `"${id}.${q.id}" uses {${unknown}}, which nobody fills there`)
      if (!q.detail_of) continue
      const parent = questions.find((p) => p.id === q.detail_of!.question)
      const real = parent?.kind === 'choice' && q.detail_of.values.every((v) => parent.options.some((o) => o.value === v))
      if (!real) fail(file, `"${id}.${q.id}" is a detail of an answer that does not exist`)
    }
  }
  return sheets
}
