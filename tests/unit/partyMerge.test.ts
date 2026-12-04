import { describe, expect, it } from 'vitest'
import { normalizePartyName, partyDisplayName, withMsPrefix } from '@/services/partyPaymentAllocation'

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

  it('prefixes firms only', () => {
    expect(partyDisplayName('RAMESH', 'individual')).toBe('RAMESH')
    expect(partyDisplayName('M/S RAMESH', 'individual')).toBe('RAMESH')
    expect(partyDisplayName('KANHA', 'firm')).toBe('M/S KANHA')
    expect(partyDisplayName('KANHA')).toBe('M/S KANHA')
  })
})
