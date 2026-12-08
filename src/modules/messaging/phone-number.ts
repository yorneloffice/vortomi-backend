/** The number typed is not a WhatsApp number Vortomi can write to. */
export class InvalidPhoneError extends Error {
  constructor() {
    super('Phone number not valid')
    this.name = 'InvalidPhoneError'
  }
}

// Venezuela: the country of the first companies and the panel's default prefix.
const DEFAULT_COUNTRY = '58'

/**
 * A typed phone number as WhatsApp ids it: digits only, country code first.
 * "+58 412-555 0101" and "0412 5550101" (a Venezuelan number written locally) both give
 * "584125550101". International numbers are 8 to 15 digits (ITU E.164).
 */
export function normalizePhone(typed: string): string {
  let digits = typed.replace(/\D/g, '')
  if (/^0\d{10}$/.test(digits) && !typed.trim().startsWith('+')) digits = DEFAULT_COUNTRY + digits.slice(1)
  if (!/^[1-9]\d{7,14}$/.test(digits)) throw new InvalidPhoneError()
  return digits
}
