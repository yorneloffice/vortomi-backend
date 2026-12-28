import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { z } from 'zod'

/** A mistake in a knowledge file: says which file and where, so whoever edits it can fix it. */
export class KnowledgeError extends Error {
  constructor(file: string, detail: string, path: readonly PropertyKey[] = []) {
    super(`knowledge/${file}${path.length ? ` (${path.map(String).join('.')})` : ''}: ${detail}`)
    this.name = 'KnowledgeError'
  }
}

/** What a knowledge file holds, checked with its schema; its first problem as a KnowledgeError. */
export function readKnowledgeFile<S extends z.ZodType>(knowledgeDir: string, file: string, schema: S): z.output<S> {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(join(knowledgeDir, file), 'utf8'))
  } catch (error) {
    throw new KnowledgeError(file, error instanceof SyntaxError ? `it is not valid JSON (${error.message})` : 'it cannot be read')
  }
  const result = schema.safeParse(data)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  throw new KnowledgeError(file, issue?.message ?? 'invalid content', issue?.path ?? [])
}
