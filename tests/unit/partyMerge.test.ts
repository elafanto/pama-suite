import { describe, expect, it } from 'vitest'
import { normalizePartyName, withMsPrefix } from '@/services/partyPaymentAllocation'

describe('party merge name normalize', () => {
  it('normalizes party names for matching', () => {
    expect(normalizePartyName('  U K  Paper  ')).toBe('u k paper')
    expect(normalizePartyName('ABC')).toBe('abc')
    expect(normalizePartyName('M/S KANHA PACKERS')).toBe('kanha packers')
    expect(normalizePartyName('M/s. KANHA PACKERS')).toBe(normalizePartyName('KANHA PACKERS'))
  })

  it('prefixes M/S once', () => {
    expect(withMsPrefix('KANHA PACKERS')).toBe('M/S KANHA PACKERS')
    expect(withMsPrefix('  M/s kanha packers ')).toBe('M/S kanha packers')
    expect(withMsPrefix('M/S KANHA PACKERS')).toBe('M/S KANHA PACKERS')
    expect(withMsPrefix('')).toBe('')
  })
})
