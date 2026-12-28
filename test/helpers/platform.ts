import { fileURLToPath } from 'node:url'
import { catalogRules } from '../../src/modules/agent/agent-catalog.ts'
import type { CompanyContent } from '../../src/modules/knowledge/company-content.ts'
import { loadKnowledge } from '../../src/modules/knowledge/knowledge.ts'

export const KNOWLEDGE_DIR = fileURLToPath(new URL('../../knowledge/', import.meta.url))
/** The real knowledge folder, as the server loads it. */
export const knowledge = loadKnowledge(KNOWLEDGE_DIR)
export const { platform } = knowledge
export const testCatalogRules = catalogRules(platform)

/** A company that wrote nothing and attends every area with its agent. */
export const plainContent: CompanyContent = { businessType: 'food', facts: {}, areaModes: { claims: 'answers' }, ruleChoices: {}, documents: [] }
