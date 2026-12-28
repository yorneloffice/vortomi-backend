/** {name} in a knowledge text: the server puts the live value in its place. */
const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g

export const placeholdersOf = (text: string): string[] => [...text.matchAll(PLACEHOLDER)].map(([, name = '']) => name)

/** Fills a text in one pass: a value that itself contains {something} is left as it is. */
export function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(PLACEHOLDER, (placeholder, name: string) => {
    const value = values[name]
    if (value === undefined) throw new Error(`No value for ${placeholder} in "${text}"`)
    return value
  })
}
