import { defineStore } from 'pinia'
import { ref } from 'vue'
import { db } from '@/data/db'
import { createRepo } from '@/data/repo'
import { useFirmStore } from './firm'
import { nowISO } from '@/data/util'
import { isInterstateGst } from '@/services/gst'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { isDeliveryChallan, isCreditNote } from '@/services/invoiceDoc'
import { invoiceTaxableSales } from '@/services/invoiceTotals'
import { softDeleteAttachmentsForEntity } from '@/services/documentAttachments'
import { findCoveringPayVouchers, shrinkReceiptForCancelledBill } from '@/services/paymentReversal'
import { onAccountNarration, onAccountRefId, type OnAccountMode } from '@/services/onAccount'
import { billPaidMarker, planLegacyPaymentsToOnAccount } from '@/services/legacyPaymentMigration'
import type { Voucher, Account, LedgerEntry, Invoice, Purchase } from '@/types/models'

const vouchersRepo = createRepo<Voucher>(db.vouchers)
const accountsRepo = createRepo<Account>(db.accounts)

function dayKey(date?: string) {
  return String(date || '').slice(0, 10)
}

const DEFAULT_ACCOUNTS = [
  { code: '1001', name: 'Cash in Hand', group: 'Current Assets', normal: 'Dr' },
  { code: '1002', name: 'Bank Account (Primary)', group: 'Current Assets', normal: 'Dr' },
  { code: '1003', name: 'Sundry Debtors', group: 'Current Assets', normal: 'Dr' },
  { code: '1004', name: 'Stock in Hand', group: 'Current Assets', normal: 'Dr' },
  { code: '1005', name: 'CGST Input Credit', group: 'Current Assets', normal: 'Dr' },
  { code: '1006', name: 'SGST Input Credit', group: 'Current Assets', normal: 'Dr' },
  { code: '1007', name: 'IGST Input Credit', group: 'Current Assets', normal: 'Dr' },
  { code: '1010', name: 'Staff Advances', group: 'Current Assets', normal: 'Dr' },
  { code: '1011', name: 'Vendor Advances', group: 'Current Assets', normal: 'Dr' },
  { code: '1101', name: 'Plant & Machinery', group: 'Fixed Assets', normal: 'Dr' },
  { code: '1102', name: 'Furniture & Fixtures', group: 'Fixed Assets', normal: 'Dr' },
  { code: '1103', name: 'Vehicles', group: 'Fixed Assets', normal: 'Dr' },
  { code: '2001', name: 'Sundry Creditors', group: 'Current Liabilities', normal: 'Cr' },
  { code: '2002', name: 'CGST Payable', group: 'Current Liabilities', normal: 'Cr' },
  { code: '2003', name: 'SGST Payable', group: 'Current Liabilities', normal: 'Cr' },
  { code: '2004', name: 'IGST Payable', group: 'Current Liabilities', normal: 'Cr' },
  { code: '2005', name: 'TDS Payable', group: 'Current Liabilities', normal: 'Cr' },
  { code: '2006', name: 'Customer Advances', group: 'Current Liabilities', normal: 'Cr' },
  { code: '3001', name: 'Capital Account', group: 'Capital & Reserves', normal: 'Cr' },
  { code: '3002', name: 'Retained Earnings', group: 'Capital & Reserves', normal: 'Cr' },
  { code: '4001', name: 'Sales Account', group: 'Sales Income', normal: 'Cr' },
  { code: '4002', name: 'Other Income', group: 'Other Income', normal: 'Cr' },
  { code: '5001', name: 'Purchase Account', group: 'Purchase Expense', normal: 'Dr' },
  { code: '5101', name: 'Salary & Wages', group: 'Direct Expense', normal: 'Dr' },
  { code: '5102', name: 'Labour Charges', group: 'Direct Expense', normal: 'Dr' },
  { code: '5103', name: 'Freight & Cartage', group: 'Direct Expense', normal: 'Dr' },
  { code: '5201', name: 'Electricity Expense', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5202', name: 'Maintenance & Repairs', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5203', name: 'Rent', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5204', name: 'Office Stationery', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5205', name: 'Telephone & Internet', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5206', name: 'Transport & Travelling', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5207', name: 'Miscellaneous Expense', group: 'Indirect Expense', normal: 'Dr' },
  { code: '5208', name: 'Round Off Expense', group: 'Indirect Expense', normal: 'Dr' },
]

export const useAccountingStore = defineStore('accounting', () => {
  const accounts = ref<Account[]>([])
  const vouchers = ref<Voucher[]>([])
  const loaded = ref(false)

  async function load() {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    if (!firmId) return

    // Load accounts
    accounts.value = await accountsRepo.all(firmId)

    // Seed if empty
    if (accounts.value.length === 0) {
      await seedAccounts(firmId)
      accounts.value = await accountsRepo.all(firmId)
    }

    // Load vouchers
    vouchers.value = await vouchersRepo.all(firmId)
    loaded.value = true
  }

  async function seedAccounts(firmId: string) {
    const now = nowISO()
    const records: Account[] = DEFAULT_ACCOUNTS.map((def) => ({
      id: `${firmId}_${def.code}`,
      firm_id: firmId,
      code: def.code,
      name: def.name,
      group: def.group,
      normal: def.normal as 'Dr' | 'Cr',
      open_bal_dr: 0,
      open_bal_cr: 0,
      is_system: true,
      is_deleted: false,
      created_at: now,
      updated_at: now,
      _dirty: true,
    }))
    await db.accounts.bulkAdd(records)
  }

  async function addAccount(data: Omit<Account, 'id' | 'firm_id' | 'is_system' | 'created_at' | 'updated_at' | 'is_deleted' | '_dirty'>) {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    const rec = await accountsRepo.create({
      ...data,
      firm_id: firmId,
      is_system: false,
    } as any)
    await load()
    return rec
  }

  async function updateAccount(id: string, patch: Partial<Account>) {
    await accountsRepo.update(id, patch)
    await load()
  }

  async function removeAccount(id: string) {
    const existing = await db.accounts.get(id)
    if (!existing || existing.is_system) return
    await accountsRepo.remove(id)
    await load()
  }

  async function getNextVoucherNo(type: Voucher['type']): Promise<string> {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    // Include soft-deleted rows so a deleted voucher's number is never reused
    // (length+1 would collide after any deletion). Next = highest suffix + 1.
    const list = await db.vouchers
      .where('firm_id')
      .equals(firmId)
      .filter((v) => v.type === type)
      .toArray()
    const re = new RegExp(`^${type}-0*(\\d+)$`)
    let max = 0
    for (const v of list) {
      const m = (v.voucher_no || '').match(re)
      if (m) max = Math.max(max, parseInt(m[1], 10))
    }
    return `${type}-${String(max + 1).padStart(4, '0')}`
  }

  async function postVoucher(
    date: string,
    type: Voucher['type'],
    narration: string,
    entries: LedgerEntry[],
    refId = '',
    refType = ''
  ): Promise<Voucher> {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    const voucherNo = await getNextVoucherNo(type)

    const rec = await vouchersRepo.create({
      firm_id: firmId,
      voucher_no: voucherNo,
      date,
      type,
      narration,
      entries,
      ref_id: refId,
      ref_type: refType,
    } as any)

    await load()
    return rec
  }

  async function reverseLedgerByRef(refId: string) {
    const active = await db.vouchers
      .where('firm_id')
      .equals(useFirmStore().activeFirmId)
      .filter((v) => v.ref_id === refId && !v.is_deleted)
      .toArray()

    for (const v of active) {
      await softDeleteAttachmentsForEntity('voucher', v.id, v.firm_id)
      await vouchersRepo.remove(v.id)
    }
    await load()
  }

  /** Drop only this bill's share of a lump receipt. Other bills on the same voucher stay. */
  async function reversePaymentShareForBill(billId: string) {
    const firmId = useFirmStore().activeFirmId
    if (!firmId || !billId) return
    const vouchers = await db.vouchers
      .where('firm_id')
      .equals(firmId)
      .filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
      .toArray()
    for (const voucher of findCoveringPayVouchers(billId, vouchers)) {
      const plan = shrinkReceiptForCancelledBill(voucher, billId)
      if (plan.action === 'delete') {
        await softDeleteAttachmentsForEntity('voucher', voucher.id, voucher.firm_id)
        await vouchersRepo.remove(voucher.id)
      } else if (plan.action === 'update') {
        await vouchersRepo.update(voucher.id, {
          narration: plan.narration,
          entries: plan.entries,
        })
      }
    }
    await load()
  }

  async function deleteVoucherById(id: string) {
    const existing = await vouchersRepo.get(id)
    if (!existing) return
    await softDeleteAttachmentsForEntity('voucher', id, existing.firm_id)
    await vouchersRepo.remove(id)
    await load()
  }

  async function postSaleToLedger(bill: Invoice) {
    if (!bill.firm_id) return
    await reverseLedgerByRef(bill.id)
    if (!isInvoiceActive(bill)) return
    if (isDeliveryChallan(bill)) return

    const firmId = bill.firm_id
    const entries: LedgerEntry[] = []
    const isInter = isInterstateGst(bill.gst_type)
    const isCredit = isCreditNote(bill)
    const kind = String(bill.doc_type || 'INVOICE').toUpperCase()
    const docLabel = kind === 'CREDIT_NOTE'
      ? 'Credit Note'
      : kind === 'DEBIT_NOTE'
        ? 'Debit Note'
        : kind === 'BILL_OF_SUPPLY'
          ? 'Bill of Supply'
          : 'Sale'

    // Dr Debtors / Cr Sales
    entries.push({
      accountId: `${firmId}_1003`,
      accountName: 'Sundry Debtors',
      debit: isCredit ? 0 : bill.grand_total,
      credit: isCredit ? bill.grand_total : 0,
    })

    entries.push({
      accountId: `${firmId}_4001`,
      accountName: 'Sales Account',
      debit: isCredit ? invoiceTaxableSales(bill) : 0,
      credit: isCredit ? 0 : invoiceTaxableSales(bill),
    })

    // Tax amounts per slab — from stored taxBuckets, else reconstructed from items
    // (imported invoices have no taxBuckets; without this their GST would be
    // dumped into Round Off by the balancing adjuster below).
    let taxAmounts: number[]
    if (bill.taxBuckets && Object.keys(bill.taxBuckets).length) {
      taxAmounts = Object.values(bill.taxBuckets).map((t: any) => Number(t.tax) || 0)
    } else {
      const bySlab: Record<number, number> = {}
      ;(bill.items || []).forEach((it: any) => {
        const tax = Math.round((it.qty || 0) * (it.rate || 0) * ((it.gst || 0) / 100) * 100) / 100
        bySlab[it.gst] = (bySlab[it.gst] || 0) + tax
      })
      taxAmounts = Object.values(bySlab)
    }
    {
      taxAmounts.forEach((tax) => {
        const half = Math.round((tax / 2) * 100) / 100
        if (isInter) {
          entries.push({
            accountId: `${firmId}_2004`,
            accountName: 'IGST Payable',
            debit: isCredit ? tax : 0,
            credit: isCredit ? 0 : tax,
          })
        } else {
          entries.push({
            accountId: `${firmId}_2002`,
            accountName: 'CGST Payable',
            debit: isCredit ? half : 0,
            credit: isCredit ? 0 : half,
          })
          entries.push({
            accountId: `${firmId}_2003`,
            accountName: 'SGST Payable',
            debit: isCredit ? half : 0,
            credit: isCredit ? 0 : half,
          })
        }
      })
    }

    // Adjust for rounding errors
    const totalDr = entries.reduce((s, e) => s + e.debit, 0)
    const totalCr = entries.reduce((s, e) => s + e.credit, 0)
    const diff = Math.round((totalDr - totalCr) * 100) / 100
    if (diff !== 0) {
      entries.push({
        accountId: `${firmId}_5208`,
        accountName: 'Round Off Expense',
        debit: diff > 0 ? 0 : -diff,
        credit: diff > 0 ? diff : 0,
      })
    }

    const narration = `${docLabel} — ${bill.party_name} — ${bill.bill_no}`
    await postVoucher(bill.date, 'SALE', narration, entries, bill.id, 'sale')
  }

  async function postPurchaseToLedger(pur: Purchase) {
    if (!pur.firm_id) return
    await reverseLedgerByRef(pur.id)

    const firmId = pur.firm_id
    const entries: LedgerEntry[] = []
    const isInter = isInterstateGst(pur.gst_type)

    entries.push({
      accountId: `${firmId}_5001`,
      accountName: 'Purchase Account',
      debit: pur.sub,
      credit: 0,
    })

    if (pur.items && pur.items.length > 0) {
      const taxBuckets: Record<number, number> = {}
      pur.items.forEach((item) => {
        const itemTax = Math.round(item.qty * item.rate * (item.gst / 100) * 100) / 100
        taxBuckets[item.gst] = (taxBuckets[item.gst] || 0) + itemTax
      })

      Object.entries(taxBuckets).forEach(([_, tax]) => {
        const half = Math.round((tax / 2) * 100) / 100
        if (isInter) {
          entries.push({
            accountId: `${firmId}_1007`,
            accountName: 'IGST Input Credit',
            debit: tax,
            credit: 0,
          })
        } else {
          entries.push({
            accountId: `${firmId}_1005`,
            accountName: 'CGST Input Credit',
            debit: half,
            credit: 0,
          })
          entries.push({
            accountId: `${firmId}_1006`,
            accountName: 'SGST Input Credit',
            debit: half,
            credit: 0,
          })
        }
      })
    }

    entries.push({
      accountId: `${firmId}_2001`,
      accountName: 'Sundry Creditors',
      debit: 0,
      credit: pur.grand_total,
    })

    // Adjust for rounding errors
    const totalDr = entries.reduce((s, e) => s + e.debit, 0)
    const totalCr = entries.reduce((s, e) => s + e.credit, 0)
    const diff = Math.round((totalCr - totalDr) * 100) / 100
    if (diff !== 0) {
      entries.push({
        accountId: `${firmId}_5208`,
        accountName: 'Round Off Expense',
        debit: diff > 0 ? diff : 0,
        credit: diff < 0 ? -diff : 0,
      })
    }

    const narration = `Purchase — ${pur.supplier_name} — ${pur.bill_no || pur.id.substring(0, 8)}`
    await postVoucher(pur.received_date || pur.date, 'PURCHASE', narration, entries, pur.id, 'purchase')
  }

  async function postPaymentVoucher(
    refId: string,
    refType: 'invoice' | 'purchase',
    amount: number,
    isWriteOff: boolean,
    writeOffAmt: number,
    date: string,
    note: string,
    paymentAccountName = 'Bank Account (Primary)',
    opts?: { replace?: boolean },
  ) {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    if (!firmId) return

    // Receipts are history. Only an explicit replace removes the previous
    // voucher for this bill. Record Payment, repair, and on-account never replace.
    if (opts?.replace === true) {
      await reverseLedgerByRef(refId + '_PAY')
    }

    const entries: LedgerEntry[] = []
    const now = date || nowISO().split('T')[0]
    const cashAmount = Math.round(Math.max(0, Number(amount) || 0) * 100) / 100
    const writeOffAmount = Math.round(Math.max(0, isWriteOff ? Number(writeOffAmt) || 0 : 0) * 100) / 100

    if (cashAmount <= 0 && writeOffAmount <= 0) {
      await load()
      return
    }

    const cashAccount = /cash/i.test(paymentAccountName) && !/bank/i.test(paymentAccountName)
    const moneyAccountId = cashAccount ? `${firmId}_1001` : `${firmId}_1002`

    if (refType === 'invoice') {
      // Receipt: Dr Bank/Cash / Cr Sundry Debtors
      // Plus optional write-off: Dr Round Off Expense
      const bill = await db.invoices.get(refId)
      if (!bill) return

      entries.push({
        accountId: moneyAccountId,
        accountName: paymentAccountName,
        debit: cashAmount,
        credit: 0,
      })

      if (writeOffAmount > 0) {
        entries.push({
          accountId: `${firmId}_5208`,
          accountName: 'Round Off Expense',
          debit: writeOffAmount,
          credit: 0,
        })
      }

      entries.push({
        accountId: `${firmId}_1003`,
        accountName: 'Sundry Debtors',
        debit: 0,
        credit: cashAmount + writeOffAmount,
      })

      const narration = `Receipt for Bill ${bill.bill_no} — ${bill.party_name}${note ? ' | ' + note : ''}`
      return postVoucher(now, 'RECEIPT', narration, entries, refId + '_PAY', 'receipt')
    } else {
      // Payment: Dr Sundry Creditors / Cr Bank/Cash
      // Plus optional write-off: Cr Round Off Expense
      const pur = await db.purchases.get(refId)
      if (!pur) return

      entries.push({
        accountId: `${firmId}_2001`,
        accountName: 'Sundry Creditors',
        debit: cashAmount + writeOffAmount,
        credit: 0,
      })

      entries.push({
        accountId: moneyAccountId,
        accountName: paymentAccountName,
        debit: 0,
        credit: cashAmount,
      })

      if (writeOffAmount > 0) {
        entries.push({
          accountId: `${firmId}_5208`,
          accountName: 'Round Off Expense',
          debit: 0,
          credit: writeOffAmount,
        })
      }

      const narration = `Payment for Bill ${pur.bill_no} — ${pur.supplier_name}${note ? ' | ' + note : ''}`
      return postVoucher(now, 'PAYMENT', narration, entries, refId + '_PAY', 'payment')
    }
  }

  /** Receipt or vendor payment against the party, not against one bill. Does not change amt_paid. */
  async function postOnAccount(opts: {
    partyId: string
    partyName: string
    mode: OnAccountMode
    amount: number
    date: string
    accountName: string
    utr?: string
    note?: string
  }) {
    const firmId = useFirmStore().activeFirmId
    if (!firmId || !opts.partyId) return
    const amount = Math.round(Math.max(0, Number(opts.amount) || 0) * 100) / 100
    if (amount <= 0) return
    const cashAccount = /cash/i.test(opts.accountName) && !/bank/i.test(opts.accountName)
    const moneyAccountId = cashAccount ? `${firmId}_1001` : `${firmId}_1002`
    const entries: LedgerEntry[] = opts.mode === 'customer'
      ? [
          { accountId: moneyAccountId, accountName: opts.accountName, debit: amount, credit: 0 },
          { accountId: `${firmId}_1003`, accountName: 'Sundry Debtors', debit: 0, credit: amount },
        ]
      : [
          { accountId: `${firmId}_2001`, accountName: 'Sundry Creditors', debit: amount, credit: 0 },
          { accountId: moneyAccountId, accountName: opts.accountName, debit: 0, credit: amount },
        ]
    return postVoucher(
      opts.date,
      opts.mode === 'customer' ? 'RECEIPT' : 'PAYMENT',
      onAccountNarration(opts.partyName, opts.utr, opts.note),
      entries,
      onAccountRefId(opts.mode, opts.partyId),
      'on_account',
    )
  }

  /**
   * Same money as a bill receipt, stored on the party (new method).
   * Does not edit amt_paid. Bill markers stop a later save from posting it twice.
   */
  async function postSettlementOnAccount(opts: {
    mode: OnAccountMode
    partyId: string
    partyName: string
    date: string
    cash: number
    writeOff?: number
    note?: string
    accountName?: string
    billIds?: string[]
    legacy?: boolean
  }) {
    const firmId = useFirmStore().activeFirmId
    if (!firmId || !opts.partyId) return
    const cash = Math.round(Math.max(0, Number(opts.cash) || 0) * 100) / 100
    const writeOff = Math.round(Math.max(0, Number(opts.writeOff) || 0) * 100) / 100
    if (cash <= 0 && writeOff <= 0) return
    const accountName = opts.accountName || 'Bank Account (Primary)'
    const cashAccount = /cash/i.test(accountName) && !/bank/i.test(accountName)
    const moneyAccountId = cashAccount ? `${firmId}_1001` : `${firmId}_1002`
    const markers = (opts.billIds || [])
      .filter(Boolean)
      .map((id) => opts.legacy ? `[LEGACY_PAY:${id}]` : billPaidMarker(id))
    const narration = [opts.note, ...markers].filter(Boolean).join(' | ')
    const entries: LedgerEntry[] = opts.mode === 'customer'
      ? [
          ...(cash > 0 ? [{ accountId: moneyAccountId, accountName, debit: cash, credit: 0 }] : []),
          ...(writeOff > 0 ? [{ accountId: `${firmId}_5208`, accountName: 'Round Off Expense', debit: writeOff, credit: 0 }] : []),
          { accountId: `${firmId}_1003`, accountName: 'Sundry Debtors', debit: 0, credit: cash + writeOff },
        ]
      : [
          { accountId: `${firmId}_2001`, accountName: 'Sundry Creditors', debit: cash + writeOff, credit: 0 },
          ...(cash > 0 ? [{ accountId: moneyAccountId, accountName, debit: 0, credit: cash }] : []),
          ...(writeOff > 0 ? [{ accountId: `${firmId}_5208`, accountName: 'Round Off Expense', debit: 0, credit: writeOff }] : []),
        ]
    return postVoucher(
      opts.date,
      opts.mode === 'customer' ? 'RECEIPT' : 'PAYMENT',
      narration,
      entries,
      onAccountRefId(opts.mode, opts.partyId),
      'on_account',
    )
  }

  /** Save old bill payments as on-account receipts. Amounts and bill paid figures stay as they are. */
  async function saveLegacyPaymentsOnAccount(): Promise<{ retagged: number; invoices: number; purchases: number }> {
    const firmId = useFirmStore().activeFirmId
    if (!firmId) return { retagged: 0, invoices: 0, purchases: 0 }
    await load()
    const invoices = await db.invoices.where('firm_id').equals(firmId).toArray()
    const purchases = await db.purchases.where('firm_id').equals(firmId).toArray()
    const plan = planLegacyPaymentsToOnAccount({
      vouchers: vouchers.value.filter((voucher) => voucher.firm_id === firmId),
      invoices,
      purchases,
    })
    for (const update of plan.updates) {
      await vouchersRepo.update(update.id, {
        ref_id: update.ref_id,
        ref_type: update.ref_type,
        narration: update.narration,
      })
    }
    for (const create of plan.creates) {
      await postSettlementOnAccount({
        mode: create.mode,
        partyId: create.partyId,
        partyName: create.partyName,
        date: create.date,
        cash: create.cash,
        writeOff: create.writeOff,
        note: create.narration,
      })
    }
    await load()
    return {
      retagged: plan.updates.length,
      invoices: plan.creates.filter((row) => row.mode === 'customer').length,
      purchases: plan.creates.filter((row) => row.mode === 'vendor').length,
    }
  }

  // Reports
  function getTrialBalance(toDate?: string) {
    const balMap: Record<string, { account: Account; dr: number; cr: number }> = {}

    // Initialize all active accounts
    accounts.value.forEach((a) => {
      balMap[a.id] = {
        account: a,
        dr: a.open_bal_dr || 0,
        cr: a.open_bal_cr || 0,
      }
    })

    // Sum active vouchers
    const end = dayKey(toDate)
    const activeVouchers = vouchers.value.filter(
      (v) => !v.is_deleted && (!end || dayKey(v.date) <= end)
    )

    activeVouchers.forEach((v) => {
      v.entries.forEach((e) => {
        if (!balMap[e.accountId]) {
          // Fallback if account was somehow deleted or not found
          balMap[e.accountId] = {
            account: {
              id: e.accountId,
              name: e.accountName,
              code: '',
              group: 'Uncategorized',
              normal: 'Dr',
              open_bal_dr: 0,
              open_bal_cr: 0,
              is_system: false,
              is_deleted: false,
              firm_id: '',
              created_at: '',
              updated_at: '',
            },
            dr: 0,
            cr: 0,
          }
        }
        balMap[e.accountId].dr += e.debit || 0
        balMap[e.accountId].cr += e.credit || 0
      })
    })

    return Object.values(balMap)
  }

  function getLedgerDetails(accountId: string, fromDate?: string, toDate?: string) {
    const acc = accounts.value.find((a) => a.id === accountId)
    if (!acc) return null

    let balance = acc.normal === 'Dr'
      ? (acc.open_bal_dr || 0) - (acc.open_bal_cr || 0)
      : (acc.open_bal_cr || 0) - (acc.open_bal_dr || 0)

    const rows: Array<{
      date: string
      voucherNo: string
      type: string
      narration: string
      debit: number
      credit: number
      balance: number
    }> = []

    // Add opening balance row
    rows.push({
      date: '',
      voucherNo: 'OPENING',
      type: 'OB',
      narration: 'Opening Balance',
      debit: acc.open_bal_dr || 0,
      credit: acc.open_bal_cr || 0,
      balance,
    })

    const activeVouchers = vouchers.value
      .filter((v) => !v.is_deleted)
      .sort((a, b) => a.date.localeCompare(b.date) || a.voucher_no.localeCompare(b.voucher_no))

    const fromDay = dayKey(fromDate)
    const toDay = dayKey(toDate)

    activeVouchers.forEach((v) => {
      const lines = (v.entries || []).filter((e) => e.accountId === accountId)
      if (!lines.length) return
      const debit = lines.reduce((s, e) => s + (Number(e.debit) || 0), 0)
      const credit = lines.reduce((s, e) => s + (Number(e.credit) || 0), 0)
      const day = dayKey(v.date)

      if (fromDay && day < fromDay) {
        const change = acc.normal === 'Dr' ? debit - credit : credit - debit
        balance += change
        rows[0].debit += debit
        rows[0].credit += credit
        rows[0].balance = balance
        return
      }

      if (toDay && day > toDay) return

      const change = acc.normal === 'Dr' ? debit - credit : credit - debit
      balance += change

      rows.push({
        date: day,
        voucherNo: v.voucher_no,
        type: v.type,
        narration: v.narration,
        debit,
        credit,
        balance,
      })
    })

    return {
      account: acc,
      rows: fromDay ? [rows[0], ...rows.slice(1).filter((r) => dayKey(r.date) >= fromDay)] : rows,
      finalBalance: balance,
    }
  }

  function getProfitAndLoss(toDate?: string) {
    const rows = getTrialBalance(toDate)

    const income = rows.filter((r) => ['Sales Income', 'Other Income'].includes(r.account.group))
    const dirExp = rows.filter((r) => ['Purchase Expense', 'Direct Expense'].includes(r.account.group))
    const indExp = rows.filter((r) => r.account.group === 'Indirect Expense')

    const netCr = (r: typeof rows[0]) => (r.cr - r.dr > 0 ? r.cr - r.dr : 0)
    const netDr = (r: typeof rows[0]) => (r.dr - r.cr > 0 ? r.dr - r.cr : 0)

    const totalIncome = income.reduce((s, r) => s + netCr(r), 0)
    const totalDirExp = dirExp.reduce((s, r) => s + netDr(r), 0)
    const grossProfit = totalIncome - totalDirExp
    const totalIndExp = indExp.reduce((s, r) => s + netDr(r), 0)
    const netProfit = grossProfit - totalIndExp

    return {
      income,
      dirExp,
      indExp,
      totalIncome,
      totalDirExp,
      grossProfit,
      totalIndExp,
      netProfit,
    }
  }

  function getBalanceSheet(toDate?: string) {
    const rows = getTrialBalance(toDate)

    const assets = rows.filter((r) => ['Current Assets', 'Fixed Assets'].includes(r.account.group))
    const liab = rows.filter((r) => r.account.group === 'Current Liabilities')
    const capital = rows.filter((r) => r.account.group === 'Capital & Reserves')

    const incomeRows = rows.filter((r) => ['Sales Income', 'Other Income'].includes(r.account.group))
    const expRows = rows.filter((r) =>
      ['Purchase Expense', 'Direct Expense', 'Indirect Expense'].includes(r.account.group)
    )

    // Net P&L (Cr - Dr for Income, Dr - Cr for Expense)
    const netPL =
      incomeRows.reduce((s, r) => s + (r.cr - r.dr), 0) -
      expRows.reduce((s, r) => s + (r.dr - r.cr), 0)

    const netDrBal = (r: typeof rows[0]) => (r.dr - r.cr > 0 ? r.dr - r.cr : 0)
    const netCrBal = (r: typeof rows[0]) => (r.cr - r.dr > 0 ? r.cr - r.dr : 0)

    const totalAssets = assets.reduce((s, r) => s + netDrBal(r), 0)
    const totalLiab = liab.reduce((s, r) => s + netCrBal(r), 0)
    // Retained Earnings/Net Profit is added to Capital
    const totalCapital = capital.reduce((s, r) => s + netCrBal(r), 0) + netPL
    const totalLiabCap = totalLiab + totalCapital

    return {
      assets,
      liab,
      capital,
      netPL,
      totalAssets,
      totalLiab,
      totalCapital,
      totalLiabCap,
      netDrBal,
      netCrBal,
    }
  }

  /** Trial-balance health: total debits must equal total credits. */
  function verifyTrialBalance(toDate?: string) {
    const rows = getTrialBalance(toDate)
    const dr = Math.round(rows.reduce((s, r) => s + r.dr, 0) * 100) / 100
    const cr = Math.round(rows.reduce((s, r) => s + r.cr, 0) * 100) / 100
    const diff = Math.round((dr - cr) * 100) / 100
    return { dr, cr, diff, balanced: Math.abs(diff) < 0.01 }
  }

  /** Re-post every sale & purchase voucher from source documents using the
   *  current (corrected) logic. Fixes ledger drift from older mis-postings.
   *  Idempotent — each post reverses its own prior voucher first. */
  async function rebuildLedger(): Promise<{ invoices: number; purchases: number }> {
    const firmId = useFirmStore().activeFirmId
    if (!firmId) return { invoices: 0, purchases: 0 }
    await load()

    const invoices = await db.invoices.where('firm_id').equals(firmId).toArray()
    const purchases = await db.purchases.where('firm_id').equals(firmId).filter((p) => !p.is_deleted).toArray()
    const activeInvoices = invoices.filter((b) => isInvoiceActive(b))

    // Sale vouchers of cancelled bills are reversed. Payment and receipt
    // vouchers are left as they are — deleting them drops old bill payments.
    for (const inv of invoices.filter((b) => !isInvoiceActive(b))) {
      await reverseLedgerByRef(inv.id)
    }
    for (const inv of activeInvoices) await postSaleToLedger(inv)
    for (const pur of purchases) await postPurchaseToLedger(pur)

    await load()
    return { invoices: activeInvoices.length, purchases: purchases.length }
  }

  /** Create missing on-account receipts for old bill payments. Does not change amounts already saved. */
  async function repairMissingPaymentVouchers(): Promise<{ invoices: number; purchases: number; retagged: number }> {
    const saved = await saveLegacyPaymentsOnAccount()
    return saved
  }

  return {
    accounts,
    vouchers,
    loaded,
    load,
    addAccount,
    updateAccount,
    removeAccount,
    postVoucher,
    deleteVoucherById,
    reverseLedgerByRef,
    reversePaymentShareForBill,
    postSaleToLedger,
    postPurchaseToLedger,
    postPaymentVoucher,
    postOnAccount,
    postSettlementOnAccount,
    saveLegacyPaymentsOnAccount,
    getTrialBalance,
    getLedgerDetails,
    getProfitAndLoss,
    getBalanceSheet,
    verifyTrialBalance,
    rebuildLedger,
    repairMissingPaymentVouchers,
  }
})
