import { describe, expect, it } from 'vitest'
import { planLegacyPaymentsToOnAccount } from '@/services/legacyPaymentMigration'
import { buildPartyLedger } from '@/services/partyLedger'
import type { Invoice, Voucher } from '@/types/models'

function invoice(partial: Partial<Invoice> & Pick<Invoice, 'id' | 'bill_no' | 'amt_paid'>): Invoice {
  return {
    firm_id: 'f',
    party_id: 'p1',
    party_name: 'Alpha',
    doc_type: 'INVOICE',
    date: '2026-06-01',
    grand_total: 10000,
    pay_status: 'PARTIAL',
    is_deleted: false,
    cancelled_at: null,
    items: [],
    notes: '',
    created_at: '',
    updated_at: '',
    ...partial,
  } as Invoice
}

function voucher(partial: Partial<Voucher>): Voucher {
  return {
    id: 'v1',
    firm_id: 'f',
    voucher_no: 'RECEIPT-0001',
    date: '2026-06-02',
    type: 'RECEIPT',
    narration: 'Receipt for Bill INV-1 — Alpha',
    ref_id: 'a_PAY',
    ref_type: 'receipt',
    is_deleted: false,
    entries: [
      { accountId: 'bank', accountName: 'Bank Account (Primary)', debit: 4000, credit: 0 },
      { accountId: 'dr', accountName: 'Sundry Debtors', debit: 0, credit: 4000 },
    ],
    created_at: '',
    updated_at: '',
    ...partial,
  } as Voucher
}

describe('old payments saved as on-account without a second copy', () => {
  it('retags an existing receipt and does not create another for the same bill', () => {
    const bill = invoice({ id: 'a', bill_no: 'INV-1', amt_paid: 4000, last_payment_date: '2026-06-02' })
    const existing = voucher({})
    const plan = planLegacyPaymentsToOnAccount({ vouchers: [existing], invoices: [bill], purchases: [] })

    expect(plan.creates).toEqual([])
    expect(plan.updates).toHaveLength(1)
    expect(plan.updates[0].ref_id).toBe('customer:p1')
    expect(plan.updates[0].ref_type).toBe('on_account')
    expect(plan.updates[0].narration).toContain('[LEGACY_PAY:a]')
    expect(existing.entries[0].debit).toBe(4000)

    const saved = voucher({
      ...existing,
      ref_id: plan.updates[0].ref_id,
      ref_type: plan.updates[0].ref_type,
      narration: plan.updates[0].narration,
    })
    const again = planLegacyPaymentsToOnAccount({ vouchers: [saved], invoices: [bill], purchases: [] })
    expect(again.updates).toEqual([])
    expect(again.creates).toEqual([])
  })

  it('creates one receipt for the same paid amount when no voucher exists', () => {
    const bill = invoice({ id: 'a', bill_no: 'INV-1', amt_paid: 2500, last_payment_date: '2026-05-01' })
    const plan = planLegacyPaymentsToOnAccount({ vouchers: [], invoices: [bill], purchases: [] })
    expect(plan.updates).toEqual([])
    expect(plan.creates).toHaveLength(1)
    expect(plan.creates[0].cash).toBe(2500)
    expect(plan.creates[0].date).toBe('2026-05-01')
    expect(plan.creates[0].narration).toContain('[LEGACY_PAY:a]')
  })

  it('counts a saved legacy receipt once in the khata', () => {
    const bill = invoice({ id: 'a', bill_no: 'INV-1', amt_paid: 4000, grand_total: 10000 })
    const saved = voucher({
      ref_id: 'customer:p1',
      ref_type: 'on_account',
      narration: 'On account — Alpha | [LEGACY_PAY:a]',
    })
    const result = buildPartyLedger([bill], [], { firmId: 'f', mode: 'customer', partyId: 'p1' }, [saved])
    expect(bill.amt_paid).toBe(4000)
    expect(result.totals.credit).toBe(4000)
    expect(result.totals.balance).toBe(6000)
    expect(result.rows.filter((row) => row.credit > 0)).toHaveLength(1)
  })
})
