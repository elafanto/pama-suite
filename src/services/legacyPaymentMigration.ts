import { parseAllocTag } from '@/services/partyPaymentAllocation'
import { onAccountNarration, onAccountRefId, type OnAccountMode } from '@/services/onAccount'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { isDeliveryChallan } from '@/services/invoiceDoc'
import type { Invoice, Purchase, Voucher } from '@/types/models'

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

export function legacyPayMarker(billId: string) {
  return `[LEGACY_PAY:${billId}]`
}

export function billPaidMarker(billId: string) {
  return `[BILL_PAID:${billId}]`
}

export function isLegacyOnAccount(narration?: string | null) {
  return /\[LEGACY_PAY:/i.test(narration || '')
}

/** True when this voucher already represents the bill's saved payment. */
export function voucherCoversBill(voucher: Pick<Voucher, 'is_deleted' | 'ref_id' | 'narration' | 'type'>, billId: string) {
  if (!billId || voucher.is_deleted) return false
  if (voucher.type !== 'RECEIPT' && voucher.type !== 'PAYMENT') return false
  if (String(voucher.ref_id || '') === `${billId}_PAY`) return true
  if (parseAllocTag(voucher.narration || '').some((part) => part.id === billId)) return true
  const note = voucher.narration || ''
  return note.includes(legacyPayMarker(billId)) || note.includes(billPaidMarker(billId))
}

export interface LegacyPaymentUpdate {
  id: string
  ref_id: string
  ref_type: 'on_account'
  narration: string
}

export interface LegacyPaymentCreate {
  mode: OnAccountMode
  partyId: string
  partyName: string
  date: string
  cash: number
  writeOff: number
  billId: string
  billNo: string
  narration: string
}

function coveredBillIds(voucher: Voucher) {
  const alloc = parseAllocTag(voucher.narration || '').map((part) => part.id)
  if (alloc.length) return alloc
  const ref = String(voucher.ref_id || '')
  if (ref.endsWith('_PAY')) {
    const billId = ref.slice(0, -4)
    return billId ? [billId] : []
  }
  return []
}

function withMarkers(narration: string, billIds: string[]) {
  const extra = billIds
    .filter((id) => id && !narration.includes(legacyPayMarker(id)))
    .map((id) => legacyPayMarker(id))
  if (!extra.length) return narration
  return [narration, ...extra].filter(Boolean).join(' | ')
}

function writeOffFromNotes(notes: string, paid: number) {
  const match = notes.match(/\[Write-off:\s*₹?([\d,.]+)/i)
  const writeOff = match ? round2(Number(String(match[1]).replace(/,/g, '')) || 0) : 0
  if (writeOff <= 0.01) return { cash: paid, writeOff: 0 }
  const cash = round2(Math.max(0, paid - writeOff))
  return { cash, writeOff: round2(Math.min(writeOff, paid)) }
}

/**
 * Move old bill payments onto on-account receipts without changing amounts.
 * Existing vouchers are retagged in place. A bill with paid amount and no voucher
 * gets one new receipt for that same amount. Invoice `amt_paid` is not edited.
 */
export function planLegacyPaymentsToOnAccount(opts: {
  vouchers: Voucher[]
  invoices: Invoice[]
  purchases: Purchase[]
}): { updates: LegacyPaymentUpdate[]; creates: LegacyPaymentCreate[] } {
  const invoices = opts.invoices
  const purchases = opts.purchases
  const invoiceById = new Map(invoices.map((row) => [row.id, row]))
  const purchaseById = new Map(purchases.map((row) => [row.id, row]))
  const updates: LegacyPaymentUpdate[] = []

  for (const voucher of opts.vouchers) {
    if (voucher.is_deleted || voucher.ref_type === 'on_account') continue
    if (voucher.type !== 'RECEIPT' && voucher.type !== 'PAYMENT') continue
    const billIds = coveredBillIds(voucher)
    if (!billIds.length) continue
    const mode: OnAccountMode = voucher.type === 'RECEIPT' ? 'customer' : 'vendor'
    let partyId = ''
    let partyName = ''
    for (const billId of billIds) {
      if (mode === 'customer') {
        const bill = invoiceById.get(billId)
        if (!bill?.party_id) continue
        partyId = bill.party_id
        partyName = bill.party_name || partyName
        break
      }
      const bill = purchaseById.get(billId)
      if (!bill?.supplier_id) continue
      partyId = bill.supplier_id
      partyName = bill.supplier_name || partyName
      break
    }
    if (!partyId) continue
    updates.push({
      id: voucher.id,
      ref_id: onAccountRefId(mode, partyId),
      ref_type: 'on_account',
      narration: withMarkers(voucher.narration || '', billIds),
    })
  }

  const covered = (billId: string) => opts.vouchers.some((voucher) => voucherCoversBill(voucher, billId))
  const creates: LegacyPaymentCreate[] = []

  for (const bill of invoices) {
    if (!isInvoiceActive(bill) || !bill.party_id || isDeliveryChallan(bill)) continue
    if (String(bill.doc_type || 'INVOICE').toUpperCase() === 'CREDIT_NOTE') continue
    const paid = round2(bill.amt_paid || 0)
    if (paid <= 0.01 || covered(bill.id)) continue
    const split = writeOffFromNotes(bill.notes || '', paid)
    if (split.cash <= 0.01 && split.writeOff <= 0.01) continue
    creates.push({
      mode: 'customer',
      partyId: bill.party_id,
      partyName: bill.party_name || '',
      date: String(bill.last_payment_date || bill.date || '').slice(0, 10),
      cash: split.cash,
      writeOff: split.writeOff,
      billId: bill.id,
      billNo: bill.bill_no,
      narration: `${onAccountNarration(bill.party_name || 'Customer', '', `Legacy payment ${bill.bill_no}, same amount`)} | ${legacyPayMarker(bill.id)}`,
    })
  }

  for (const bill of purchases) {
    if (bill.is_deleted || !bill.supplier_id) continue
    const paid = round2(bill.amt_paid || 0)
    if (paid <= 0.01 || covered(bill.id)) continue
    const split = writeOffFromNotes(bill.notes || '', paid)
    if (split.cash <= 0.01 && split.writeOff <= 0.01) continue
    creates.push({
      mode: 'vendor',
      partyId: bill.supplier_id,
      partyName: bill.supplier_name || '',
      date: String(bill.last_payment_date || bill.received_date || bill.date || '').slice(0, 10),
      cash: split.cash,
      writeOff: split.writeOff,
      billId: bill.id,
      billNo: bill.bill_no || bill.id.slice(0, 8),
      narration: `${onAccountNarration(bill.supplier_name || 'Vendor', '', `Legacy payment ${bill.bill_no || ''}, same amount`)} | ${legacyPayMarker(bill.id)}`,
    })
  }

  return { updates, creates }
}
