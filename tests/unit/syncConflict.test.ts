import { describe, expect, it } from 'vitest'
import {
  partyKindAfterPull,
  partyKindFromCloud,
  shouldKeepBothCopies,
} from '@/services/sync'

describe('sync conflict keeps both copies', () => {
  it('holds when local is dirty and cloud is newer', () => {
    expect(shouldKeepBothCopies(
      { updated_at: '2026-11-01T00:00:00.000Z', _dirty: true },
      '2026-11-02T00:00:00.000Z',
    )).toBe(true)
  })

  it('pushes when local is dirty but newer than cloud', () => {
    expect(shouldKeepBothCopies(
      { updated_at: '2026-11-03T00:00:00.000Z', _dirty: true },
      '2026-11-02T00:00:00.000Z',
    )).toBe(false)
  })

  it('applies cloud when local is clean', () => {
    expect(shouldKeepBothCopies(
      { updated_at: '2026-11-01T00:00:00.000Z', _dirty: false },
      '2026-11-02T00:00:00.000Z',
    )).toBe(false)
    expect(shouldKeepBothCopies(undefined, '2026-11-02T00:00:00.000Z')).toBe(false)
    expect(shouldKeepBothCopies({ updated_at: '2026-11-01T00:00:00.000Z', _dirty: true }, null)).toBe(false)
  })
})

describe('party_kind survives pull', () => {
  it('accepts only firm or individual', () => {
    expect(partyKindFromCloud('individual')).toBe('individual')
    expect(partyKindFromCloud('firm')).toBe('firm')
    expect(partyKindFromCloud('person')).toBeUndefined()
    expect(partyKindFromCloud(null)).toBeUndefined()
  })

  it('keeps the local kind when cloud has no column yet', () => {
    expect(partyKindAfterPull(undefined, 'individual')).toBe('individual')
    expect(partyKindAfterPull(null, 'firm')).toBe('firm')
    expect(partyKindAfterPull('individual', 'firm')).toBe('individual')
    expect(partyKindAfterPull(undefined, undefined)).toBeUndefined()
  })
})
