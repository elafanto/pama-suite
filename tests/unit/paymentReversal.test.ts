import { describe, expect, it } from 'vitest'
import {
  allocatedReceiptOnBill,
  findCoveringPayVouchers,
  planInvoicePaymentClear,
  planPurchasePaymentClear,
  relatedInvoicePaymentIds,
  relatedPurchasePaymentIds,
  shrinkReceiptForCancelledBill,
  describeBillCancelMoney,
} from '@/services/paymentReversal'
import type { Invoice, Purchase, Voucher } from '@/types/models'

function voucher(partial: Partial<Voucher> & Pick<Voucher, 'id' | 'ref_id' | 'narration'>): Voucher {
  return {
    firm_id: 'f1',
    voucher_no: 'R-1',
    date: '2026-08-15',
    type: 'RECEIPT',
    entries: [],
    created_at: '',
    updated_at: '',
    is_deleted: false,
    ...partial,
  }
}

describe('paymentReversal', () => {
  it('clears only one bill when no payment voucher on primary', () => {
    const invoices = [
      { id: 'i1', party_id: 'c1', party_name: 'Buyer', amt_paid: 5000, last_payment_date: '2026-08-10' },
      { id: 'i2', party_id: 'c1', party_name: 'Buyer', amt_paid: 3000, last_payment_date: '2026-08-10' },
    ] as Invoice[]

    expect(relatedInvoicePaymentIds(invoices[0], invoices, false)).toEqual(['i1'])
  })

  it('clears only the voucher bill when there is no ALLOC tag', () => {
    const invoices = [
      { id: 'i1', party_id: 'c1', party_name: 'Buyer', amt_paid: 37643, last_payment_date: '2026-08-15' },
      { id: 'i2', party_id: 'c1', party_name: 'Buyer', amt_paid: 62357, last_payment_date: '2026-08-15' },
      { id: 'i3', party_id: 'c1', party_name: 'Buyer', amt_paid: 0, last_payment_date: '' },
    ] as Invoice[]

    expect(relatedInvoicePaymentIds(invoices[0], invoices, true)).toEqual(['i1'])
  })

  it('does not clear other party bills on same date', () => {
    const purchases = [
      { id: 'p1', supplier_id: 'v1', supplier_name: 'A', amt_paid: 1000, last_payment_date: '2026-08-01', is_deleted: false },
      { id: 'p2', supplier_id: 'v2', supplier_name: 'B', amt_paid: 2000, last_payment_date: '2026-08-01', is_deleted: false },
    ] as Purchase[]

    expect(relatedPurchasePaymentIds(purchases[0], purchases, true)).toEqual(['p1'])
  })

  it('finds covering voucher when secondary bill is only in ALLOC tag', () => {
    const v = voucher({
      id: 'v1',
      ref_id: 'i1_PAY',
      narration: 'Lump | [ALLOC:i1=100.00|INV-1;i2=50.00|INV-2]',
    })
    expect(findCoveringPayVouchers('i2', [v]).map((row) => row.id)).toEqual(['v1'])
    expect(findCoveringPayVouchers('i1', [v]).map((row) => row.id)).toEqual(['v1'])
    expect(findCoveringPayVouchers('i9', [v])).toEqual([])
  })

  it('plans clear of secondary lump bill: reverse primary voucher + zero ALLOC bills', () => {
    const invoices = [
      { id: 'i1', party_id: 'c1', party_name: 'Buyer', amt_paid: 100, last_payment_date: '2026-08-15', bill_no: 'INV-1' },
      { id: 'i2', party_id: 'c1', party_name: 'Buyer', amt_paid: 50, last_payment_date: '2026-08-15', bill_no: 'INV-2' },
      { id: 'i3', party_id: 'c1', party_name: 'Buyer', amt_paid: 999, last_payment_date: '2026-08-15', bill_no: 'INV-3' },
    ] as Invoice[]
    const vouchers = [
      voucher({
        id: 'v1',
        ref_id: 'i1_PAY',
        narration: 'Lump ₹150 | INV-1 ₹100.00 + INV-2 ₹50.00 | [ALLOC:i1=100.00|INV-1;i2=50.00|INV-2]',
      }),
    ]

    // Clear from secondary bill i2 — old bug: no voucher reverse, only i2 zeroed.
    const plan = planInvoicePaymentClear(invoices[1], invoices, vouchers)
    expect(plan.hasCoveringVoucher).toBe(true)
    expect(plan.voucherRefIds).toEqual(['i1_PAY'])
    expect(plan.voucherIds).toEqual(['v1'])
    expect(plan.billIds.sort()).toEqual(['i1', 'i2'])
    expect(plan.billIds).not.toContain('i3')
  })

  it('plans purchase clear from ALLOC on vendor lump payment', () => {
    const purchases = [
      { id: 'p1', supplier_id: 'v1', supplier_name: 'A', amt_paid: 200, last_payment_date: '2026-08-01', is_deleted: false },
      { id: 'p2', supplier_id: 'v1', supplier_name: 'A', amt_paid: 100, last_payment_date: '2026-08-01', is_deleted: false },
    ] as Purchase[]
    const vouchers = [
      voucher({
        id: 'vp1',
        type: 'PAYMENT',
        ref_id: 'p1_PAY',
        narration: '[ALLOC:p1=200.00|PB-1;p2=100.00|PB-2]',
      }),
    ]

    const plan = planPurchasePaymentClear(purchases[1], purchases, vouchers)
    expect(plan.voucherRefIds).toEqual(['p1_PAY'])
    expect(plan.billIds.sort()).toEqual(['p1', 'p2'])
  })

  it('shrinks a lump receipt to the bills that stay, and deletes a single-bill receipt', () => {
    const lump = voucher({
      id: 'v1',
      ref_id: 'i1_PAY',
      type: 'RECEIPT',
      narration: '[ALLOC:i1=100.00|INV-1;i2=50.00|INV-2]',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 150, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 150 },
      ],
    })
    const shrunk = shrinkReceiptForCancelledBill(lump, 'i2')
    expect(shrunk.action).toBe('update')
    if (shrunk.action !== 'update') return
    expect(shrunk.narration).toContain('i1=100.00')
    expect(shrunk.narration).not.toContain('i2=')
    expect(shrunk.entries.find((e) => e.accountName.includes('Bank'))?.debit).toBe(100)
    expect(shrunk.entries.find((e) => e.accountName.includes('Debtors'))?.credit).toBe(100)

    const only = voucher({
      id: 'v2',
      ref_id: 'i9_PAY',
      narration: 'Receipt',
      entries: [],
    })
    expect(shrinkReceiptForCancelledBill(only, 'i9').action).toBe('delete')

    const kept = voucher({
      id: 'v1',
      ref_id: 'i1_PAY',
      type: 'RECEIPT',
      narration: shrunk.narration,
      entries: shrunk.entries,
    })
    expect(shrinkReceiptForCancelledBill(kept, 'i2').action).toBe('none')
  })

  it('describes cancel money: none, full reverse, remaining receipt, and leftover advance', () => {
    expect(describeBillCancelMoney('i1', []).summary).toContain('No receipt on this bill')
    expect(describeBillCancelMoney('i1', []).reverseRupees).toBe(0)

    const own = voucher({
      id: 'v-own',
      voucher_no: 'R-9',
      ref_id: 'i9_PAY',
      narration: 'Receipt',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 500, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 500 },
      ],
    })
    const full = describeBillCancelMoney('i9', [own])
    expect(full.receiptCount).toBe(1)
    expect(full.reverseRupees).toBe(500)
    expect(full.summary).toContain('full receipt will be reversed')
    expect(full.advanceStays).toBe(false)

    const lump = voucher({
      id: 'v-lump',
      voucher_no: 'R-2',
      ref_id: 'i1_PAY',
      narration: 'Excess ₹20.00 → customer advance | [ALLOC:i1=100.00|INV-1;i2=50.00|INV-2]',
      entries: [
        { accountId: 'b', accountName: 'Cash in Hand', debit: 150, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 150 },
      ],
    })
    const part = describeBillCancelMoney('i2', [lump])
    expect(part.rows[0].action).toBe('update')
    expect(part.reverseRupees).toBe(50)
    expect(part.summary).toContain('receipt for the other bills will remain')
    expect(part.advanceStays).toBe(true)
    expect(part.summary).toContain('advance will remain on the ledger')

    const already = voucher({
      id: 'v-kept',
      voucher_no: 'R-2',
      ref_id: 'i2_PAY',
      narration: '[ALLOC:i1=100.00|INV-1]',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 100, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 100 },
      ],
    })
    const none = describeBillCancelMoney('i2', [already])
    expect(none.receiptCount).toBe(0)
    expect(none.summary).toContain('already removed')
  })

  it('counts only the receipt share on the bill, not the paid figure', () => {
    const lump = voucher({
      id: 'v1',
      ref_id: 'i1_PAY',
      narration: '[ALLOC:i1=10510.00|INV-0046;i2=4490.00|INV-0049]',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 15000, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 15000 },
      ],
    })
    const loose = voucher({
      id: 'v2',
      ref_id: 'customer:p1',
      ref_type: 'on_account',
      narration: 'On account — A-One',
      entries: [
        { accountId: 'b', accountName: 'Bank Account', debit: 100000, credit: 0 },
        { accountId: 'd', accountName: 'Sundry Debtors', debit: 0, credit: 100000 },
      ],
    })
    expect(allocatedReceiptOnBill('i1', [lump, loose])).toBe(10510)
    expect(allocatedReceiptOnBill('i2', [lump, loose])).toBe(4490)
  })
})
