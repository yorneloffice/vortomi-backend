import { randomBytes } from 'node:crypto'

/** "P-7K3F9Q": short enough to read out on the phone, without look-alike letters. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
export const newOrderCode = () => `P-${[...randomBytes(6)].map((b) => ALPHABET[b % ALPHABET.length]).join('')}`
