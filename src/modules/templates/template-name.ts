/** Meta's rule for template names: lower case, digits and underscores, at most 512 characters. */
export const META_NAME = /^[a-z0-9_]{1,512}$/

// Room left for a "_NN" suffix when the name is taken.
const MAX_BASE = 500
const FALLBACK = 'template'

/**
 * The technical name Meta needs, built from the name the company typed:
 * "Aviso de pedido Nº 2" -> "aviso_de_pedido_n_2". Accents are dropped, anything
 * else that is not a letter or digit becomes one underscore.
 */
export function technicalName(displayName: string): string {
  const base = displayName
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_BASE)
    .replace(/_+$/, '')
  return base || FALLBACK
}

/** The name itself when free, otherwise the first free "name_2", "name_3"... */
export function firstFreeName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}_${n}`
    if (!taken.has(candidate)) return candidate
  }
}
