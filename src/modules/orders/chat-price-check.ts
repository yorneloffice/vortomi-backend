import type { ChatTurn } from '../agent/chat-model.ts'

// The model reads the chat, but its word is not enough for money: a price counts only when the
// business itself wrote it, in dollars, and a product only when the chat names it.

const DOLLARS = /(?:\$|\busd|\bref\.?)\s*(\d{1,6}(?:[.,]\d{1,2})?)(?![\d.,]*\d)|(\d{1,6}(?:[.,]\d{1,2})?)\s*(?:\$|usd\b|d[oó]lar)/gi

/** Every price in dollars the business wrote («$14,00», «14 $», «USD 14.00», «14 dólares»), in cents. */
export function pricesSaid(history: readonly ChatTurn[]): Set<number> {
  const cents = new Set<number>()
  for (const { from, text } of history) {
    if (from !== 'business') continue
    for (const match of text.matchAll(DOLLARS)) cents.add(Math.round(Number((match[1] ?? match[2])!.replace(',', '.')) * 100))
  }
  return cents
}

const words = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3)

/** Whether every word of the product's name is in the chat (plurals aside). */
export function isNamed(product: string, history: readonly ChatTurn[]): boolean {
  const said = words(history.map((t) => t.text).join(' '))
  const name = words(product)
  return name.length > 0 && name.every((w) => said.some((s) => s === w || s.startsWith(w) || (s.length >= 4 && w.startsWith(s))))
}
