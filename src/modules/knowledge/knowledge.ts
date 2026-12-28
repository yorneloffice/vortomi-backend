import { type SuggestedSheets, loadSuggestedSheets } from './business-types.ts'
import { type Platform, loadPlatform } from './platform.ts'

/** Everything the server reads from the knowledge folder, once, when it starts. */
export interface Knowledge {
  platform: Platform
  suggested: SuggestedSheets
}

/** Reads and checks the folder; throws a KnowledgeError that names the file and the place. */
export function loadKnowledge(knowledgeDir: string): Knowledge {
  return { platform: loadPlatform(knowledgeDir), suggested: loadSuggestedSheets(knowledgeDir) }
}
