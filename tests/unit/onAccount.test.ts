import { describe, expect, it } from 'vitest'
import { buildPartyLedger } from '@/services/partyLedger'
import { settlementHeadline } from '@/services/onAccount'
import type { Invoice, Party, Voucher } from '@/types/models'

const firmId = 'firm-1'

function invoice(partial: Partial<Invoice> & Pick<Invoice, 'id' | 'bill_no' | 'date' | 'grand_total'>): Invoice {
  return {
    firm_id: firmId,
    party_id: 'p1',
    party_name: 'Alpha Papers',
    doc_type: 'INVOICE',
    amt_paid: 0,
    pay_status: 'UNPAID',
    is_deleted: false,
    cancelled_at: null,
    items: [],
    sub_total: partial.grand_total,
    total_tax: 0,
    notes: '',
    created_at: '',
    updated_at: '',
    _dirty: false,
    ...partial,
  } as Invoice
}

function party(partial: Partial<Party> = {}): Party {
  return {
    id: 'p1',
    firm_id: firmId,
    name: 'Alpha Papers',
    roles: ['customer'],
    gst: '',
    phone: '',
    email: '',
    addr: '',
    city: '',
    pin: '',
    state: '',
    is_consumer: false,
    bank: '',
    acno: '',
    ifsc: '',
    acname: '',
    is_deleted: false,
    created_at: '',
    updated_at: '',
    ...partial,
  }
}

function onAccount(amount: number, date = '2026-12-20'): Voucher {
  return {
    id: 'v-on',
    firm_id: firmId,
    voucher_no: 'RECEIPT-0099',
    date,
    type: 'RECEIPT',
    narration: 'On account — Alpha Papers',
    ref_id: 'customer:p1',
    ref_type: 'on_account',
    is_deleted: false,
    entries: [
      { accountId: 'bank', accountName: 'Bank Account (Primary)', debit: amount, credit: 0 },
      { accountId: 'debtors', accountName: 'Sundry Debtors', debit: 0, credit: amount },
    ],
    created_at: '',
    updated_at: '',
  } as Voucher
}

describe('on account receipts leave old bill payments alone', () => {
  it('reduces the live balance and does not need amt_paid', () => {
    const bills = [
      invoice({ id: 'a', bill_no: 'INV-1', date: '2026-07-01', grand_total: 10000, amt_paid: 4000, pay_status: 'PARTIAL' }),
      invoice({ id: 'b', bill_no: 'INV-2', date: '2026-08-01', grand_total: 5000 }),
    ]
    const result = buildPartyLedger(bills, [], { firmId, mode: 'customer', partyId: 'p1' }, [onAccount(5000)], [], {
      parties: [party()],
    })

    expect(bills[0].amt_paid).toBe(4000)
    expect(result.totals.balance).toBe(10000)
    expect(result.rows.some((row) => row.id === 'v-on:onacct')).toBe(true)
    const lines = result.settlements[0]?.lines || []
    expect(lines.find((line) => line.refNo === 'INV-1')?.remaining).toBe(5000)
    expect(lines.find((line) => line.refNo === 'INV-2')?.remaining).toBe(5000)
  })

  it('covers a locked month with the same FIFO as an open month', () => {
    const bills = [
      invoice({ id: 'old', bill_no: 'INV-OLD', date: '2026-11-15', grand_total: 8000 }),
      invoice({ id: 'new', bill_no: 'INV-NEW', date: '2026-12-10', grand_total: 3000 }),
    ]
    const result = buildPartyLedger(bills, [], { firmId, mode: 'customer', partyId: 'p1' }, [onAccount(9000)], [], {
      parties: [party({ opening_receivable: 2000, opening_date: '2026-04-01' })],
      lockedSalesMonths: ['2026-11'],
    })

    expect(result.totals.balance).toBe(4000)
    const lines = result.settlements[0]?.lines || []
    expect(lines.find((line) => line.refNo === 'OPENING')?.remaining).toBe(0)
    expect(lines.find((line) => line.refNo === 'INV-OLD')?.remaining).toBe(1000)
    expect(lines.find((line) => line.refNo === 'INV-NEW')?.remaining).toBe(3000)
    expect(result.settlements[0]?.headline || '').not.toContain('Locked month')
  })

  it('leaves a held bill unpaid and pays the next one', () => {
    const bills = [
      invoice({ id: 'old', bill_no: 'INV-OLD', date: '2026-07-01', grand_total: 8000, payment_hold: true }),
      invoice({ id: 'new', bill_no: 'INV-NEW', date: '2026-08-01', grand_total: 3000 }),
    ]
    const result = buildPartyLedger(bills, [], { firmId, mode: 'customer', partyId: 'p1' }, [onAccount(3000)], [], {
      parties: [party()],
    })
    const lines = result.settlements[0]?.lines || []
    expect(lines.find((line) => line.refNo === 'INV-OLD')?.remaining).toBe(8000)
    expect(lines.find((line) => line.refNo === 'INV-NEW')?.remaining).toBe(0)
    expect(result.settlements[0]?.headline || '').toContain('on hold')
  })

  it('formats the settlement line', () => {
    const text = settlementHeadline([
      { date: '2026-12-01', refNo: 'INV-10', amount: 100, remaining: 0, locked: false, kind: 'bill' },
      { date: '2026-12-12', refNo: 'INV-11', amount: 18000, remaining: 18000, locked: false, kind: 'bill' },
    ], 0)
    expect(text).toContain('Settled through 1 Dec')
    expect(text).toContain('INV-11')
  })
})
