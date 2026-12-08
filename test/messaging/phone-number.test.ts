import { describe, expect, it } from 'vitest'
import { InvalidPhoneError, normalizePhone } from '../../src/modules/messaging/phone-number.ts'

describe('normalizePhone', () => {
  it('keeps digits with the country code first', () => {
    expect(normalizePhone('+58 412-555 0101')).toBe('584125550101')
    expect(normalizePhone('1 (415) 555-0101')).toBe('14155550101')
  })

  it('reads a Venezuelan number written locally', () => {
    expect(normalizePhone('0412 5550101')).toBe('584125550101')
  })

  it('refuses what cannot be a WhatsApp number', () => {
    for (const typed of ['', 'abc', '1234567', '0123456789012345', '+0412 5550101']) expect(() => normalizePhone(typed)).toThrow(InvalidPhoneError)
  })
})
