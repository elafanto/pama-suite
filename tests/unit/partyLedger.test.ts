import { describe, expect, it } from 'vitest'
import { allocateCustomerReceipt } from '@/services/partyPaymentAllocation'
import { buildPartyLedger, debtorControlGap, resolvePaymentLedgerDate, resolvePaymentLedgerAmount } from '@/services/partyLedger'
import type { Invoice, PartyAdvance, Purchase, Voucher } from '@/types/models'

const firmId = 'firm-1'
const partyId = 'party-uk'

function invoice(partial: Partial<Invoice> & Pick<Invoice, 'id' | 'bill_no' | 'date' | 'grand_total'>): Invoice {
  return {
    firm_id: firmId,
    party_id: partyId,
    party_name: 'U K Paper Converters PVT LTD',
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

function purchase(partial: Partial<Purchase> & Pick<Purchase, 'id' | 'bill_no' | 'date' | 'grand_total'>): Purchase {
  return {
    firm_id: firmId,
    supplier_id: partyId,
    supplier_name: 'U K Paper Converters PVT LTD',
    amt_paid: 0,
    pay_status: 'UNPAID',
    is_deleted: false,
    items: [],
    sub_total: partial.grand_total,
    total_tax: 0,
    notes: '',
    created_at: '',
    updated_at: '',
    _dirty: false,
    ...partial,
  } as Purchase
}

function advance(partial: Partial<PartyAdvance> & Pick<PartyAdvance, 'id' | 'amount' | 'remaining' | 'direction'>): PartyAdvance {
  return {
    firm_id: firmId,
    party_id: partyId,
    party_name: 'U K Paper Converters PVT LTD',
    date: '2026-07-01',
    mode: 'bank',
    narration: '',
    status: partial.remaining <= 0.01 ? 'applied' : partial.remaining < partial.amount - 0.01 ? 'partial' : 'open',
    applications: [],
    is_deleted: false,
    created_at: '',
    updated_at: '',
    _dirty: false,
    ...partial,
  } as PartyAdvance
}

describe('party ledger lump sum allocation', () => {
  const invoices = [
    invoice({ id: 'inv-18', bill_no: 'INV-0018', date: '2026-07-13', grand_total: 37643, amt_paid: 100000, pay_status: 'PAID' }),
    invoice({ id: 'inv-19', bill_no: 'INV-0019', date: '2026-07-16', grand_total: 142800 }),
    invoice({ id: 'inv-21', bill_no: 'INV-0021', date: '2026-07-22', grand_total: 50190 }),
  ]

  it('does not invent a lump-sum credit when amt_paid has no voucher', () => {
    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'both',
      partyId,
      from: '2026-05-31',
      to: '2026-08-24',
    })

    expect(result.totals.debit).toBe(230633)
    expect(result.totals.credit).toBe(0)
    expect(result.totals.balance).toBe(230633)
    expect(result.totals.outstanding).toBe(230633)
    expect(result.rows.filter((row) => row.id.endsWith(':paid'))).toHaveLength(0)
    expect(result.warnings.some((w) => w.includes('INV-0018'))).toBe(false)

    const inv19Bill = result.rows.find((row) => row.id === 'inv-19:bill')
    const inv21Bill = result.rows.find((row) => row.id === 'inv-21:bill')
    expect(inv19Bill?.outstanding).toBe(142800)
    expect(inv21Bill?.outstanding).toBe(50190)
  })

  it('splits future lump sum payments across open invoices', () => {
    const openInvoices = [
      invoice({ id: 'inv-18', bill_no: 'INV-0018', date: '2026-07-13', grand_total: 37643 }),
      invoice({ id: 'inv-19', bill_no: 'INV-0019', date: '2026-07-16', grand_total: 142800 }),
      invoice({ id: 'inv-21', bill_no: 'INV-0021', date: '2026-07-22', grand_total: 50190 }),
    ]

    const allocations = allocateCustomerReceipt(openInvoices, 'inv-18', 100000)
    expect(allocations).toEqual([
      { id: 'inv-18', amount: 37643 },
      { id: 'inv-19', amount: 62357 },
    ])
  })

  it('shows payment on payment date, not bill date', () => {
    const vouchers = [{
      id: 'v1',
      firm_id: firmId,
      ref_id: 'inv-18_PAY',
      type: 'RECEIPT',
      date: '2026-08-15',
      is_deleted: false,
      updated_at: '2026-08-15T00:00:00.000Z',
      entries: [{ accountId: 'b', accountName: 'Bank Account', debit: 100000, credit: 0 }],
    }] as Voucher[]

    expect(resolvePaymentLedgerDate('inv-18', '2026-07-13', '', vouchers)).toBe('2026-08-15')
    expect(resolvePaymentLedgerAmount('inv-18', 37643, 'customer', vouchers)).toBe(100000)

    const result = buildPartyLedger(
      [invoice({ id: 'inv-18', bill_no: 'INV-0018', date: '2026-07-13', grand_total: 37643, amt_paid: 100000, pay_status: 'PAID' })],
      [],
      { firmId, mode: 'customer', partyId, from: '2026-08-01', to: '2026-08-31' },
      vouchers,
    )

    const paid = result.rows.find((r) => r.id === 'v1:paid' || r.id === 'inv-18:paid')
    expect(paid?.date).toBe('2026-08-15')
    expect(paid?.credit).toBe(100000)
    expect(result.rows.find((r) => r.id === 'inv-18:bill')).toBeUndefined()
  })

  it('keeps correct outstanding when payment month differs from bill month', () => {
    const invoices = [
      invoice({ id: 'inv-18', bill_no: 'INV-0018', date: '2026-07-13', grand_total: 37643, amt_paid: 100000, pay_status: 'PAID', last_payment_date: '2026-08-15' }),
      invoice({ id: 'inv-19', bill_no: 'INV-0019', date: '2026-07-16', grand_total: 142800 }),
      invoice({ id: 'inv-21', bill_no: 'INV-0021', date: '2026-07-22', grand_total: 50190 }),
    ]

    const aug = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      partyId,
      from: '2026-08-01',
      to: '2026-08-31',
    })

    // No receipt voucher: do not invent a credit in August.
    // Closing still carries July, so balance is not zero just because this month is empty.
    expect(aug.rows).toHaveLength(0)
    expect(aug.totals.balance).toBe(230633)
    expect(aug.totals.outstanding).toBe(230633)
    expect(aug.warnings.some((w) => w.includes('INV-0018'))).toBe(false)
  })

  it('does not double-count lump sum — one receipt for voucher cash on payment date', () => {
    const vouchers = [{
      id: 'v1',
      firm_id: firmId,
      ref_id: 'inv-18_PAY',
      type: 'RECEIPT',
      date: '2026-08-15',
      narration: 'Lump | [ALLOC:inv-18=37643.00|INV-0018;inv-19=62357.00|INV-0019]',
      is_deleted: false,
      updated_at: '2026-08-15T00:00:00.000Z',
      entries: [{ accountId: 'b', accountName: 'Bank Account', debit: 100000, credit: 0 }],
    }] as Voucher[]

    const split = [
      invoice({ id: 'inv-18', bill_no: 'INV-0018', date: '2026-07-13', grand_total: 37643, amt_paid: 37643, pay_status: 'PAID', last_payment_date: '2026-08-15' }),
      invoice({ id: 'inv-19', bill_no: 'INV-0019', date: '2026-07-16', grand_total: 142800, amt_paid: 62357, pay_status: 'PARTIAL', last_payment_date: '2026-08-15' }),
      invoice({ id: 'inv-21', bill_no: 'INV-0021', date: '2026-07-22', grand_total: 50190 }),
    ]

    const result = buildPartyLedger(split, [], { firmId, mode: 'customer', partyId }, vouchers)

    expect(result.totals.credit).toBe(100000)
    expect(result.totals.outstanding).toBe(130633)
    const receipt = result.rows.find((r) => r.id === 'v1:paid')
    expect(receipt?.credit).toBe(100000)
    expect(receipt?.date).toBe('2026-08-15')
    expect(result.rows.filter((r) => r.id.endsWith(':paid'))).toHaveLength(1)
  })

  it('write-off shows cash receipt separately from settlement amount', () => {
    const vouchers = [{
      id: 'v-wo',
      firm_id: firmId,
      ref_id: 'inv-18_PAY',
      type: 'RECEIPT',
      date: '2026-08-20',
      is_deleted: false,
      updated_at: '',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 9000, credit: 0 },
        { accountId: 'r', accountName: 'Round Off Expense', debit: 1000, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 10000 },
      ],
    }] as Voucher[]

    const result = buildPartyLedger(
      [invoice({
        id: 'inv-18',
        bill_no: 'INV-0018',
        date: '2026-07-13',
        grand_total: 10000,
        amt_paid: 10000,
        pay_status: 'PAID',
        notes: '[Write-off: ₹1000.00 — Settlement discount]',
      })],
      [],
      { firmId, mode: 'customer', partyId },
      vouchers,
    )

    expect(result.rows.find((r) => r.id === 'v-wo:paid')?.credit).toBe(9000)
    expect(result.rows.find((r) => r.id === 'v-wo:writeoff')?.credit).toBe(1000)
    expect(result.rows.find((r) => r.id === 'v-wo:paid')?.date).toBe('2026-08-20')
  })
})

describe('party ledger open advances vs outstanding', () => {
  it('nets open customer advance into outstanding so it matches balance', () => {
    const invoices = [
      invoice({ id: 'inv-1', bill_no: 'INV-0001', date: '2026-07-10', grand_total: 10000 }),
    ]
    const advances = [
      advance({ id: 'adv-1', date: '2026-07-15', amount: 3000, remaining: 3000, direction: 'in' }),
    ]

    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      partyId,
    }, [], advances)

    expect(result.totals.balance).toBe(7000)
    expect(result.totals.outstanding).toBe(7000)
    // Advance is dated after the bill, so the bill row keeps the outstanding at bill time.
    expect(result.rows.find((r) => r.id === 'inv-1:bill')?.outstanding).toBe(10000)
    expect(result.rows.find((r) => r.id === 'adv-1:adv')?.outstanding).toBe(3000)
  })

  it('applies earlier open advance when computing bill outstanding', () => {
    const invoices = [
      invoice({ id: 'inv-1b', bill_no: 'INV-0001B', date: '2026-07-20', grand_total: 10000 }),
    ]
    const advances = [
      advance({ id: 'adv-1b', date: '2026-07-05', amount: 3000, remaining: 3000, direction: 'in' }),
    ]

    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      partyId,
    }, [], advances)

    expect(result.totals.balance).toBe(7000)
    expect(result.totals.outstanding).toBe(7000)
    expect(result.rows.find((r) => r.id === 'inv-1b:bill')?.outstanding).toBe(7000)
  })

  it('nets open vendor advance into purchase outstanding', () => {
    const purchases = [
      purchase({ id: 'pur-1', bill_no: 'PO-0001', date: '2026-07-12', grand_total: 8000 }),
    ]
    const advances = [
      advance({ id: 'adv-v1', date: '2026-07-01', amount: 2500, remaining: 2500, direction: 'out' }),
    ]

    const result = buildPartyLedger([], purchases, {
      firmId,
      mode: 'vendor',
      partyId,
    }, [], advances)

    expect(result.totals.balance).toBe(5500)
    expect(result.totals.outstanding).toBe(5500)
    expect(result.rows.find((r) => r.id === 'pur-1:bill')?.outstanding).toBe(5500)
  })

  it('does not double-count advance already applied via amt_paid fallback', () => {
    const invoices = [
      invoice({
        id: 'inv-2',
        bill_no: 'INV-0002',
        date: '2026-07-10',
        grand_total: 10000,
        amt_paid: 4000,
        pay_status: 'PARTIAL',
        last_payment_date: '2026-07-15',
      }),
    ]
    const advances = [
      advance({ id: 'adv-2', date: '2026-07-01', amount: 5000, remaining: 1000, direction: 'in' }),
    ]

    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      partyId,
    }, [], advances)

    // No voucher for the ₹4000: it is a warning, not a credit. Only the open advance reduces the bill.
    expect(result.totals.balance).toBe(9000)
    expect(result.totals.outstanding).toBe(9000)
    expect(result.rows.find((r) => r.id === 'inv-2:bill')?.outstanding).toBe(9000)
    expect(result.warnings.some((w) => w.includes('INV-0002'))).toBe(false)
  })

  it('shows zero outstanding when open advance exceeds bills', () => {
    const invoices = [
      invoice({ id: 'inv-3', bill_no: 'INV-0003', date: '2026-07-20', grand_total: 2000 }),
    ]
    const advances = [
      advance({ id: 'adv-3', date: '2026-07-01', amount: 5000, remaining: 5000, direction: 'in' }),
    ]

    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      partyId,
    }, [], advances)

    expect(result.totals.balance).toBe(-3000)
    expect(result.totals.outstanding).toBe(0)
    expect(result.rows.find((r) => r.id === 'inv-3:bill')?.outstanding).toBe(0)
  })

  it('keeps outstanding flat when an advance is applied to a bill', () => {
    const invoices = [
      invoice({
        id: 'inv-2',
        bill_no: 'INV-0002',
        date: '2026-07-10',
        grand_total: 10000,
        amt_paid: 4000,
        pay_status: 'PARTIAL',
      }),
    ]
    const open = advance({ id: 'adv-open', date: '2026-07-01', amount: 5000, remaining: 5000, direction: 'in' })
    const applied = advance({
      id: 'adv-open',
      date: '2026-07-01',
      amount: 5000,
      remaining: 1000,
      direction: 'in',
      applications: [{
        bill_id: 'inv-2',
        bill_kind: 'invoice',
        bill_no: 'INV-0002',
        amount: 4000,
        date: '2026-07-15',
      }],
    })

    const before = buildPartyLedger(invoices, [], { firmId, mode: 'customer', partyId }, [], [open])
    const after = buildPartyLedger(invoices, [], { firmId, mode: 'customer', partyId }, [], [applied])

    expect(before.totals.outstanding).toBe(5000)
    expect(after.totals.outstanding).toBe(5000)
    expect(after.rows.some((r) => r.id === 'adv-open:apply:inv-2')).toBe(true)
    expect(after.warnings.some((w) => w.includes('INV-0002'))).toBe(false)
  })

  it('still shows a lump receipt when the primary bill is cancelled and another bill is live', () => {
    const vouchers = [{
      id: 'v-live',
      firm_id: firmId,
      ref_id: 'inv-dead_PAY',
      type: 'RECEIPT',
      date: '2026-08-15',
      narration: '[ALLOC:inv-dead=40.00|INV-D;inv-live=60.00|INV-L]',
      is_deleted: false,
      updated_at: '',
      entries: [{ accountId: 'b', accountName: 'Bank Account', debit: 100, credit: 0 }],
    }] as Voucher[]
    const invoices = [
      invoice({ id: 'inv-dead', bill_no: 'INV-D', date: '2026-07-01', grand_total: 40, cancelled_at: '2026-08-01' }),
      invoice({ id: 'inv-live', bill_no: 'INV-L', date: '2026-07-02', grand_total: 60, amt_paid: 60, pay_status: 'PAID' }),
    ]
    const result = buildPartyLedger(invoices, [], { firmId, mode: 'customer', partyId }, vouchers)
    expect(result.rows.some((r) => r.id === 'v-live:paid')).toBe(true)
    expect(result.totals.credit).toBe(100)
    expect(result.warnings.some((w) => w.includes('INV-L'))).toBe(false)
  })
})

describe('party ledger closing is not the last visible row', () => {
  it('keeps old dues in the closing when this month has no rows', () => {
    const result = buildPartyLedger(
      [invoice({ id: 'old', bill_no: 'OLD-1', date: '2026-07-01', grand_total: 10000 })],
      [],
      { firmId, mode: 'customer', partyId, from: '2026-12-01', to: '2026-12-22' },
    )
    expect(result.rows).toHaveLength(0)
    expect(result.totals.balance).toBe(10000)
    expect(result.totals.outstanding).toBe(10000)
  })

  it('sums every customer, instead of keeping only the last party', () => {
    const vouchers = [{
      id: 'v-beta',
      firm_id: firmId,
      ref_id: 'b_PAY',
      type: 'RECEIPT',
      date: '2026-12-05',
      is_deleted: false,
      updated_at: '',
      entries: [{ accountId: 'bank', accountName: 'Bank Account', debit: 500, credit: 0 }],
    }] as Voucher[]
    const invoices = [
      invoice({ id: 'a', bill_no: 'A-1', date: '2026-07-01', grand_total: 10000, party_id: 'p1', party_name: 'Alpha' }),
      invoice({ id: 'b', bill_no: 'B-1', date: '2026-07-02', grand_total: 2500, party_id: 'p2', party_name: 'Beta' }),
    ]
    const result = buildPartyLedger(invoices, [], {
      firmId,
      mode: 'customer',
      from: '2026-12-01',
      to: '2026-12-22',
    }, vouchers)

    expect(result.rows).toHaveLength(1)
    expect(result.totals.balance).toBe(12000)
    expect(result.totals.outstanding).toBe(12000)
    expect(result.closings).toHaveLength(2)
  })
})

describe('sundry debtors control gap', () => {
  it('ties the account to the khata after opening and open advances', () => {
    expect(debtorControlGap({ glNet: 6000, opening: 0, khataBalance: 5000, openAdvances: 1000 })).toBe(0)
    expect(debtorControlGap({ glNet: 12000, opening: 2000, khataBalance: 10000, openAdvances: 0 })).toBe(0)
    expect(debtorControlGap({ glNet: 0, opening: 0, khataBalance: 10000, openAdvances: 0 })).toBe(-10000)
  })
})
