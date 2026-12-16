import { describe, expect, it } from 'vitest'
import { buildSalesCompare } from '@/services/salesCompare'
import type { Invoice } from '@/types/models'

const firmId = 'firm-1'

function inv(date: string, grand: number, extra: Partial<Invoice> = {}): Invoice {
  return {
    id: `${date}-${grand}-${extra.doc_type || 'INVOICE'}`,
    firm_id: firmId,
    party_id: 'p1',
    party_name: 'Acme',
    bill_no: date,
    doc_type: 'INVOICE',
    date,
    amt_paid: 0,
    pay_status: 'UNPAID',
    is_deleted: false,
    cancelled_at: null,
    items: [],
    sub: grand,
    total_tax: 0,
    grand_total: grand,
    round_off: 0,
    notes: '',
    gst_type: 'IGST',
    party_snapshot: {},
    created_at: '',
    updated_at: '',
    _dirty: false,
    ...extra,
  } as Invoice
}

const ref = new Date(2026, 11, 16)

describe('buildSalesCompare', () => {
  it('compares this week with last week, Monday start, and skips days still ahead', () => {
    const rows = [
      inv('2026-12-14', 100),
      inv('2026-12-15', 50),
      inv('2026-12-07', 40),
      inv('2026-12-17', 999),
    ]
    const day = buildSalesCompare(rows, firmId, 'day', ref)
    expect(day.points).toHaveLength(7)
    expect(day.points[0]).toMatchObject({ label: 'Mon', current: 100, previous: 40, future: false })
    expect(day.points[1]).toMatchObject({ current: 50, previous: 0 })
    expect(day.points[3].future).toBe(true)
    expect(day.currentTotal).toBe(150)
    expect(day.previousTotal).toBe(40)
    expect(day.points[3].current).toBe(999)
  })

  it('ignores cancelled bills, credit notes, and other firms', () => {
    const rows = [
      inv('2026-12-16', 80),
      inv('2026-12-16', 20, { cancelled_at: '2026-12-16' }),
      inv('2026-12-16', 30, { doc_type: 'CREDIT_NOTE' }),
      inv('2026-12-16', 70, { firm_id: 'other' }),
    ]
    const day = buildSalesCompare(rows, firmId, 'day', ref)
    expect(day.points[2].current).toBe(80)
  })

  it('pairs this FY months with last FY and clips the open month', () => {
    const rows = [
      inv('2026-04-10', 1000),
      inv('2025-04-10', 400),
      inv('2026-12-10', 100),
      inv('2025-12-10', 50),
      inv('2025-12-20', 80),
      inv('2027-01-05', 900),
    ]
    const month = buildSalesCompare(rows, firmId, 'month', ref)
    const apr = month.points.find((p) => p.label === 'Apr')
    const dec = month.points.find((p) => p.label === 'Dec')
    const jan = month.points.find((p) => p.label === 'Jan')
    expect(apr).toMatchObject({ current: 1000, previous: 400, future: false })
    expect(dec).toMatchObject({ current: 100, previous: 50 })
    expect(jan?.future).toBe(true)
    expect(jan?.current).toBe(0)
    expect(month.currentTotal).toBe(1100)
    expect(month.previousTotal).toBe(450)
  })

  it('puts a Sunday in the Monday week before it', () => {
    const sunday = new Date(2026, 11, 13)
    const rows = [inv('2026-12-07', 25)]
    const week = buildSalesCompare(rows, firmId, 'week', sunday)
    const last = week.points[week.points.length - 1]
    expect(last.label).toBe('7 Dec')
    expect(last.current).toBe(25)
  })
})
