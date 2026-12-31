import { parseAllocTag, buildAllocTag } from '@/services/partyPaymentAllocation'
import { voucherCoversBill } from '@/services/legacyPaymentMigration'
import type { Invoice, LedgerEntry, Purchase, Voucher } from '@/types/models'

/** Active payment/receipt vouchers that settle this bill (own `_PAY` ref, ALLOC tag, or saved on-account marker). */
export function findCoveringPayVouchers(billId: string, vouchers: Voucher[]): Voucher[] {
  const out: Voucher[] = []
  const seen = new Set<string>()
  for (const v of vouchers) {
    if (!voucherCoversBill(v, billId)) continue
    if (seen.has(v.id)) continue
    seen.add(v.id)
    out.push(v)
  }
  return out
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

/** Cash plus write-off on this voucher. Does not look at the bill's amt_paid. */
function voucherSettledAmount(voucher: Voucher) {
  const isPayment = voucher.type === 'PAYMENT'
  let money = 0
  for (const entry of voucher.entries || []) {
    const name = entry.accountName || ''
    if (/bank|cash/i.test(name)) money += isPayment ? (entry.credit || 0) : (entry.debit || 0)
    else if (/round\s*off/i.test(name)) money += isPayment ? (entry.credit || 0) : (entry.debit || 0)
  }
  return round2(money)
}

/**
 * What receipts actually gave this bill. ALLOC amount wins.
 * A voucher with no split counts only when it is that bill's own receipt.
 * On-account cash with no bill tag is not included.
 */
export function allocatedReceiptOnBill(billId: string, vouchers: Voucher[]) {
  let total = 0
  for (const voucher of findCoveringPayVouchers(billId, vouchers)) {
    const parts = parseAllocTag(voucher.narration || '')
    const mine = parts.find((part) => part.id === billId)
    if (mine) {
      total += mine.amount
      continue
    }
    if (String(voucher.ref_id || '') === `${billId}_PAY`) total += voucherSettledAmount(voucher)
  }
  return round2(total)
}

function uniqIds(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))]
}

/** Bills cleared with this receipt. Without an ALLOC tag, only the voucher's own bill. */
export function relatedInvoicePaymentIds(primary: Invoice, _invoices: Invoice[], _hasPrimaryVoucher: boolean): string[] {
  return [primary.id]
}

export function relatedPurchasePaymentIds(primary: Purchase, _purchases: Purchase[], _hasPrimaryVoucher: boolean): string[] {
  return [primary.id]
}

export interface PaymentClearPlan {
  /** Voucher `ref_id`s to soft-delete via reverseLedgerByRef */
  voucherRefIds: string[]
  /** Voucher row ids (fallback delete by id) */
  voucherIds: string[]
  /** Invoice / purchase ids whose amt_paid should be zeroed */
  billIds: string[]
  /** True when any covering payment voucher was found */
  hasCoveringVoucher: boolean
}

/**
 * Plan a payment clear for a customer invoice.
 * Finds the real RECEIPT/PAYMENT voucher even when this bill is only in `[ALLOC:…]`
 * (lump posted on another bill's `_PAY` ref).
 */
export function planInvoicePaymentClear(
  primary: Invoice,
  invoices: Invoice[],
  vouchers: Voucher[],
): PaymentClearPlan {
  const covering = findCoveringPayVouchers(primary.id, vouchers)
  const voucherIds = covering.map((v) => v.id)
  const voucherRefIds = uniqIds(covering.map((v) => String(v.ref_id || '')).filter(Boolean))

  const allocBillIds: string[] = []
  for (const v of covering) {
    for (const part of parseAllocTag(v.narration || '')) {
      allocBillIds.push(part.id)
    }
  }

  let billIds: string[]
  if (allocBillIds.length) {
    // Prefer exact ALLOC membership over same-date heuristic (avoids wiping unrelated same-day receipts).
    billIds = uniqIds([primary.id, ...allocBillIds])
  } else if (covering.length) {
    billIds = relatedInvoicePaymentIds(primary, invoices, true)
  } else {
    billIds = [primary.id]
  }

  return {
    voucherRefIds,
    voucherIds,
    billIds,
    hasCoveringVoucher: covering.length > 0,
  }
}

/** Same as planInvoicePaymentClear for vendor purchases. */
export function planPurchasePaymentClear(
  primary: Purchase,
  purchases: Purchase[],
  vouchers: Voucher[],
): PaymentClearPlan {
  const covering = findCoveringPayVouchers(primary.id, vouchers)
  const voucherIds = covering.map((v) => v.id)
  const voucherRefIds = uniqIds(covering.map((v) => String(v.ref_id || '')).filter(Boolean))

  const allocBillIds: string[] = []
  for (const v of covering) {
    for (const part of parseAllocTag(v.narration || '')) {
      allocBillIds.push(part.id)
    }
  }

  let billIds: string[]
  if (allocBillIds.length) {
    billIds = uniqIds([primary.id, ...allocBillIds])
  } else if (covering.length) {
    billIds = relatedPurchasePaymentIds(primary, purchases, true)
  } else {
    billIds = [primary.id]
  }

  return {
    voucherRefIds,
    voucherIds,
    billIds,
    hasCoveringVoucher: covering.length > 0,
  }
}

export type ReceiptShrinkPlan =
  | { action: 'none' }
  | { action: 'delete' }
  | { action: 'update'; narration: string; entries: LedgerEntry[] }

function replaceAllocTag(narration: string, parts: { id: string; amount: number; billNo: string }[]): string {
  const tag = buildAllocTag(
    parts.map((p) => ({ id: p.id, amount: p.amount })),
    Object.fromEntries(parts.map((p) => [p.id, p.billNo])),
  )
  if (/\[ALLOC:[^\]]+\]/.test(narration)) return narration.replace(/\[ALLOC:[^\]]+\]/, tag)
  return `${narration} ${tag}`.trim()
}

function cutAmount(current: number, left: number): { next: number; left: number } {
  const cut = Math.min(Math.max(0, current), left)
  return { next: round2(current - cut), left: round2(left - cut) }
}

/** Reduce the money side of a receipt/payment by this bill's ALLOC amount. */
function reducePayEntries(voucher: Voucher, amount: number): LedgerEntry[] {
  const entries = (voucher.entries || []).map((e) => ({ ...e }))
  let moneyLeft = amount
  let partyLeft = amount
  const isReceipt = voucher.type !== 'PAYMENT'

  for (const entry of entries) {
    if (moneyLeft <= 0.01) break
    const name = entry.accountName || ''
    if (!/bank|cash/i.test(name)) continue
    if (isReceipt && entry.debit > 0) {
      const cut = cutAmount(entry.debit, moneyLeft)
      entry.debit = cut.next
      moneyLeft = cut.left
    } else if (!isReceipt && entry.credit > 0) {
      const cut = cutAmount(entry.credit, moneyLeft)
      entry.credit = cut.next
      moneyLeft = cut.left
    }
  }

  for (const entry of entries) {
    if (partyLeft <= 0.01) break
    const name = entry.accountName || ''
    if (isReceipt && /debtor/i.test(name) && entry.credit > 0) {
      const cut = cutAmount(entry.credit, partyLeft)
      entry.credit = cut.next
      partyLeft = cut.left
    } else if (!isReceipt && /creditor/i.test(name) && entry.debit > 0) {
      const cut = cutAmount(entry.debit, partyLeft)
      entry.debit = cut.next
      partyLeft = cut.left
    }
  }

  return entries.filter((e) => (e.debit || 0) > 0.009 || (e.credit || 0) > 0.009)
}

/**
 * Cancelled bill drops only its ALLOC share.
 * A voucher that only covered this bill is deleted. Other bills stay on the receipt.
 */
export function shrinkReceiptForCancelledBill(voucher: Voucher, billId: string): ReceiptShrinkPlan {
  const parts = parseAllocTag(voucher.narration || '')
  const mine = parts.find((p) => p.id === billId)
  const ownRef = voucher.ref_id === `${billId}_PAY`

  if (mine) {
    const rest = parts.filter((p) => p.id !== billId)
    if (!rest.length) return { action: 'delete' }
    const entries = reducePayEntries(voucher, mine.amount)
    const money = entries.reduce((sum, e) => {
      const name = e.accountName || ''
      if (!/bank|cash/i.test(name)) return sum
      return sum + (voucher.type === 'PAYMENT' ? (e.credit || 0) : (e.debit || 0))
    }, 0)
    if (money <= 0.01) return { action: 'delete' }
    return {
      action: 'update',
      narration: replaceAllocTag(voucher.narration || '', rest),
      entries,
    }
  }

  // This bill is already off the ALLOC tag. Own `_PAY` ref must not delete
  // the receipt while other bills are still listed on it (rebuild is idempotent).
  if (parts.length) return { action: 'none' }

  if (ownRef) return { action: 'delete' }
  return { action: 'none' }
}

function payVoucherMoney(voucher: Voucher): number {
  const isPayment = voucher.type === 'PAYMENT'
  let money = 0
  for (const entry of voucher.entries || []) {
    const name = entry.accountName || ''
    if (!/bank|cash/i.test(name)) continue
    money += isPayment ? (entry.credit || 0) : (entry.debit || 0)
  }
  return round2(money)
}

function inr(n: number): string {
  return round2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const EXCESS_ADVANCE_NOTE = /Excess ₹[\d,.]+\s*→\s*(customer|vendor) advance/i

export interface BillCancelMoneyRow {
  id: string
  voucherNo: string
  amount: number
  action: 'delete' | 'update' | 'none'
  line: string
}

export interface BillCancelMoney {
  /** Receipts that will still reverse money (not ones already off this bill). */
  receiptCount: number
  reverseRupees: number
  rows: BillCancelMoneyRow[]
  /** Covering receipt said the extra amount sits on a separate advance. */
  advanceStays: boolean
  summary: string
}

/**
 * Hindi preview before cancel: which receipts reverse, how much, and whether
 * a separate customer/vendor advance stays untouched.
 */
export function describeBillCancelMoney(billId: string, vouchers: Voucher[]): BillCancelMoney {
  const covering = findCoveringPayVouchers(billId, vouchers)
  const rows: BillCancelMoneyRow[] = []
  let reverseRupees = 0
  let advanceStays = false

  for (const voucher of covering) {
    const narration = voucher.narration || ''
    if (EXCESS_ADVANCE_NOTE.test(narration)) advanceStays = true
    const plan = shrinkReceiptForCancelledBill(voucher, billId)
    const mine = parseAllocTag(narration).find((part) => part.id === billId)
    const amount = mine ? mine.amount : (plan.action === 'delete' ? payVoucherMoney(voucher) : 0)
    const voucherNo = voucher.voucher_no || voucher.id.slice(0, 8)
    let line: string
    if (plan.action === 'delete') {
      reverseRupees = round2(reverseRupees + amount)
      line = `${voucherNo}: ₹${inr(amount)} — full receipt will be reversed`
    } else if (plan.action === 'update') {
      reverseRupees = round2(reverseRupees + amount)
      line = `${voucherNo}: ₹${inr(amount)} — reversed from this bill. The receipt for the other bills will remain`
    } else {
      line = `${voucherNo}: already removed from this bill`
    }
    rows.push({ id: voucher.id, voucherNo, amount, action: plan.action, line })
  }

  const receiptCount = rows.filter((row) => row.action !== 'none').length
  const bits: string[] = []
  if (!covering.length) {
    bits.push('No receipt on this bill. Only the bill will be cancelled.')
  } else if (!receiptCount) {
    bits.push('The receipt for this bill was already removed. Only the bill will be cancelled.')
    bits.push(...rows.map((row) => row.line))
  } else {
    bits.push(`${receiptCount} receipt(s). ₹${inr(reverseRupees)} will be reversed.`)
    bits.push(...rows.map((row) => row.line))
  }
  if (advanceStays) {
    bits.push('The separate advance will not be reduced by this receipt. The advance will remain on the ledger.')
  }

  return {
    receiptCount,
    reverseRupees,
    rows,
    advanceStays,
    summary: bits.join('\n'),
  }
}
