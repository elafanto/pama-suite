import { describe, expect, it } from 'vitest'
import { suggestBankColumnMapping, bankLineFingerprint, layoutBankSheetRows } from '@/services/bankStatementParse'
import { buildBankMatchSuggestions } from '@/services/bankStatementMatch'
import { allocateCustomerReceipt } from '@/services/partyPaymentAllocation'
import { resolvePaymentLedgerDate, buildPartyLedger } from '@/services/partyLedger'
import type { Invoice, Party, Purchase, Voucher } from '@/types/models'

describe('bank statement reconcile helpers', () => {
  it('suggests common bank export columns', () => {
    const map = suggestBankColumnMapping(['Txn Date', 'Withdrawal', 'Deposit', 'Narration', 'Ref No'])
    expect(map.date).toBe('Txn Date')
    expect(map.debitAmount).toBe('Withdrawal')
    expect(map.creditAmount).toBe('Deposit')
    expect(map.narration).toBe('Narration')
  })

  it('skips bank preamble rows and reads all transactions below header', () => {
    const matrix = [
      ['HDFC Bank', '', '', ''],
      ['Account Statement', '', '', ''],
      ['', '', '', ''],
      ['Txn Date', 'Withdrawal', 'Deposit', 'Narration'],
      ['2026-08-01', 1000, '', 'NEFT ABC'],
      ['2026-08-02', '', 5000, 'IMPS Buyer'],
      ['2026-08-03', 250, '', 'Charges'],
      ['2026-08-04', '', 1200, 'RTGS'],
      ['2026-08-05', 800, '', 'NEFT XYZ'],
    ]
    const layout = layoutBankSheetRows(matrix)
    expect(layout.headerRowIndex).toBe(3)
    expect(layout.dataRows).toHaveLength(5)
    expect(layout.headers).toContain('Txn Date')
  })

  it('classifies exact debit match to purchase (payment after bill)', () => {
    const parties = [{ id: 'v1', name: 'ABC Traders', acno: '123456', ifsc: 'HDFC0001', roles: ['vendor'] }] as Party[]
    const purchases = [{
      id: 'p1',
      firm_id: 'f1',
      supplier_id: 'v1',
      supplier_name: 'ABC Traders',
      bill_no: 'B-10',
      date: '2026-08-01',
      grand_total: 10000,
      amt_paid: 0,
      is_deleted: false,
    }] as Purchase[]

    const suggestions = buildBankMatchSuggestions({
      lines: [{
        rowIndex: 1,
        date: '2026-08-02',
        amount: 10000,
        side: 'debit',
        narration: 'NEFT to ABC Traders 123456',
        utr: '',
        partyHint: '',
        raw: {},
      }],
      invoices: [] as Invoice[],
      purchases,
      parties,
    })

    expect(suggestions[0].matchKind).toBe('exact')
    expect(suggestions[0].confidence).toBe('high')
    expect(suggestions[0].selectedIds).toContain('p1')
    expect(bankLineFingerprint(suggestions[0].line)).toContain('10000.00')
  })

  it('rejects bill dated after payment (advance, not exact)', () => {
    const parties = [{ id: 'v1', name: 'ABC Traders', acno: '123456', roles: ['vendor'] }] as Party[]
    const purchases = [{
      id: 'p1',
      firm_id: 'f1',
      supplier_id: 'v1',
      supplier_name: 'ABC Traders',
      bill_no: 'B-10',
      date: '2026-08-10',
      grand_total: 10000,
      amt_paid: 0,
      is_deleted: false,
    }] as Purchase[]

    const suggestions = buildBankMatchSuggestions({
      lines: [{
        rowIndex: 1,
        date: '2026-08-02',
        amount: 10000,
        side: 'debit',
        narration: 'NEFT ABC Traders 123456',
        utr: '',
        partyHint: '',
        raw: {},
      }],
      invoices: [] as Invoice[],
      purchases,
      parties,
    })

    expect(suggestions[0].matchKind).toBe('advance')
    expect(suggestions[0].selectedIds).toEqual([])
  })

  it('classifies lump sum across two open purchases', () => {
    const parties = [{ id: 'v1', name: 'ABC Traders', acno: '123456', roles: ['vendor'] }] as Party[]
    const purchases = [
      {
        id: 'p1',
        firm_id: 'f1',
        supplier_id: 'v1',
        supplier_name: 'ABC Traders',
        bill_no: 'B-1',
        date: '2026-08-01',
        grand_total: 4000,
        amt_paid: 0,
        is_deleted: false,
      },
      {
        id: 'p2',
        firm_id: 'f1',
        supplier_id: 'v1',
        supplier_name: 'ABC Traders',
        bill_no: 'B-2',
        date: '2026-08-05',
        grand_total: 6000,
        amt_paid: 0,
        is_deleted: false,
      },
    ] as Purchase[]

    const suggestions = buildBankMatchSuggestions({
      lines: [{
        rowIndex: 1,
        date: '2026-08-08',
        amount: 10000,
        side: 'debit',
        narration: 'RTGS ABC Traders 123456',
        utr: '',
        partyHint: '',
        raw: {},
      }],
      invoices: [] as Invoice[],
      purchases,
      parties,
    })

    expect(suggestions[0].matchKind).toBe('lump')
    expect(suggestions[0].confidence).toBe('medium')
    expect(suggestions[0].selectedIds).toEqual(['p1', 'p2'])
  })

  it('classifies partial payment when amount is below top bill outstanding', () => {
    const parties = [{ id: 'v1', name: 'ABC Traders', acno: '123456', roles: ['vendor'] }] as Party[]
    const purchases = [{
      id: 'p1',
      firm_id: 'f1',
      supplier_id: 'v1',
      supplier_name: 'ABC Traders',
      bill_no: 'B-10',
      date: '2026-08-01',
      grand_total: 10000,
      amt_paid: 0,
      is_deleted: false,
    }] as Purchase[]

    const suggestions = buildBankMatchSuggestions({
      lines: [{
        rowIndex: 1,
        date: '2026-08-02',
        amount: 4000,
        side: 'debit',
        narration: 'NEFT ABC Traders 123456',
        utr: '',
        partyHint: '',
        raw: {},
      }],
      invoices: [] as Invoice[],
      purchases,
      parties,
    })

    expect(suggestions[0].matchKind).toBe('partial')
    expect(suggestions[0].selectedIds).toContain('p1')
  })

  it('excludes credit notes from sale-side match pool', () => {
    const parties = [{ id: 'c1', name: 'Buyer Co', acno: '998877', roles: ['customer'] }] as Party[]
    const invoices = [{
      id: 'cn1',
      firm_id: 'f1',
      party_id: 'c1',
      party_name: 'Buyer Co',
      doc_type: 'CREDIT_NOTE',
      bill_no: 'CN-1',
      date: '2026-08-01',
      grand_total: 5000,
      amt_paid: 0,
      is_deleted: false,
      cancelled_at: null,
    }] as Invoice[]

    const suggestions = buildBankMatchSuggestions({
      lines: [{
        rowIndex: 1,
        date: '2026-08-02',
        amount: 5000,
        side: 'credit',
        narration: 'NEFT Buyer Co 998877',
        utr: '',
        partyHint: '',
        raw: {},
      }],
      invoices,
      purchases: [] as Purchase[],
      parties,
    })

    expect(suggestions[0].matchKind).toBe('unmatched')
    expect(suggestions[0].candidates).toHaveLength(0)
  })

  it('limits FIFO spill to user-selected bill ids', () => {
    const invoices = [
      {
        id: 'inv-1',
        firm_id: 'f1',
        party_id: 'c1',
        party_name: 'Buyer',
        doc_type: 'INVOICE',
        bill_no: 'INV-1',
        date: '2026-08-01',
        grand_total: 4000,
        amt_paid: 0,
        is_deleted: false,
        cancelled_at: null,
      },
      {
        id: 'inv-2',
        firm_id: 'f1',
        party_id: 'c1',
        party_name: 'Buyer',
        doc_type: 'INVOICE',
        bill_no: 'INV-2',
        date: '2026-08-05',
        grand_total: 6000,
        amt_paid: 0,
        is_deleted: false,
        cancelled_at: null,
      },
    ] as Invoice[]

    const all = allocateCustomerReceipt(invoices, 'inv-1', 10000)
    expect(all).toEqual([{ id: 'inv-1', amount: 4000 }, { id: 'inv-2', amount: 6000 }])

    const onlyFirst = allocateCustomerReceipt(invoices, 'inv-1', 10000, ['inv-1'])
    expect(onlyFirst).toEqual([{ id: 'inv-1', amount: 4000 }])
  })
})

describe('party ledger payment date', () => {
  it('uses last_payment_date over bill date', () => {
    expect(resolvePaymentLedgerDate('inv1', '2026-07-01', '2026-08-15')).toBe('2026-08-15')
  })

  it('falls back to payment voucher date', () => {
    const vouchers = [{
      id: 'v1',
      firm_id: 'f1',
      ref_id: 'inv1_PAY',
      type: 'RECEIPT',
      date: '2026-08-20',
      is_deleted: false,
      updated_at: '2026-08-20T00:00:00.000Z',
    }] as Voucher[]
    expect(resolvePaymentLedgerDate('inv1', '2026-07-01', '', vouchers)).toBe('2026-08-20')
  })

  it('does not invent a receipt row from amt_paid when no voucher exists', () => {
    const invoices = [{
      id: 'inv-1',
      firm_id: 'firm-1',
      party_id: 'p1',
      party_name: 'Buyer',
      doc_type: 'INVOICE',
      bill_no: 'INV-1',
      date: '2026-07-01',
      grand_total: 1000,
      amt_paid: 1000,
      pay_status: 'PAID',
      last_payment_date: '2026-08-10',
      is_deleted: false,
      cancelled_at: null,
    }] as Invoice[]

    const result = buildPartyLedger(invoices, [], {
      firmId: 'firm-1',
      mode: 'customer',
      partyId: 'p1',
      from: '2026-07-01',
      to: '2026-08-31',
    })

    expect(result.rows.find((r) => r.id === 'inv-1:paid')).toBeUndefined()
    const bill = result.rows.find((r) => r.id === 'inv-1:bill')
    expect(bill?.date).toBe('2026-07-01')
    expect(result.warnings.some((w) => w.includes('INV-1'))).toBe(false)
  })
})
