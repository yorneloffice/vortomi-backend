import type { MessageType } from '../../db/schema/enums.ts'
import type { Platform } from '../knowledge/platform.ts'
import type { PhraseKey } from '../knowledge/platform.schema.ts'

/**
 * The customer sent a file and nothing else (2026-11-18, the user's texts, option B of each). The
 * agent can neither see nor hear it, so it never pretends to: it says, in first person and
 * informally, that it got it, and a person takes the conversation. Closed, it says so: «Dame un
 * momentico» would promise a quick answer. The texts are in knowledge/platform/phrases.json.
 */
const ACK: Partial<Record<MessageType, PhraseKey>> = { image: 'files.image', audio: 'files.audio', document: 'files.document', video: 'files.video' }

/** How a file shows in the conversation the model reads: it knows one came, and what it said. */
const LABEL: Partial<Record<MessageType, string>> = { image: 'photo', audio: 'voice note', document: 'document', video: 'video', sticker: 'sticker' }

export function historyText(type: MessageType, body: string | null): string {
  const text = body?.trim()
  const label = LABEL[type]
  if (!label) return text || `[${type}]`
  return text ? `[${label}] ${text}` : `[${label}]`
}

export interface PendingMessage {
  type: MessageType
  body: string | null
}

/**
 * What to do with what the customer wrote since the business last answered (newest first):
 * a file with no text of its own gets the fixed line of its kind (the newest one) and goes to a
 * person; stickers alone get no answer, like an emoji; anything else is the model's (null).
 */
export function mediaTurn(phrases: Platform['phrases'], pending: PendingMessage[], openNow: boolean): { reply: string } | 'silent' | null {
  const file = pending.find((m) => ACK[m.type] && !m.body?.trim())
  if (file) return { reply: phrases[openNow ? ACK[file.type]! : 'files.while_closed'] }
  if (pending.length && pending.every((m) => m.type === 'sticker' && !m.body?.trim())) return 'silent'
  return null
}
