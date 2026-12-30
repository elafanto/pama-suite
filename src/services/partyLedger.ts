import { isInvoiceActive } from '@/services/invoiceStatus'
import { isOnAccountVoucher, parseOnAccountRef, settlementHeadline, type SettlementLine } from '@/services/onAccount'
import { isLegacyOnAccount } from '@/services/legacyPaymentMigration'
import {
  isCustomerCreditDoc,
  isCustomerDebitDoc,
  normalizePartyName as normalizePartyNameShared,
  parseAllocTag,
} from '@/services/partyPaymentAllocation'
import type { Invoice, Party, PartyAdvance, Purchase, Voucher } from '@/types/models'

export type PartyLedgerMode = 'customer' | 'vendor' | 'both'
export type PartyLedgerDocType = 'invoice' | 'purchase' | 'advance' | 'opening' | 'on_account'

export interface PartyLedgerFilters {
  firmId: string
  mode: PartyLedgerMode
  partyId?: string
  partyName?: string
  from?: string
  to?: string
  month?: string
  pendingOnly?: boolean
  minAmount?: number | null
  maxAmount?: number | null
  minOutstanding?: number | null
  maxOutstanding?: number | null
}

export interface PartyLedgerPartyOption {
  id: string
  name: string
  roles: PartyLedgerMode[]
  source: 'party' | 'document'
}

export interface PartyLedgerRow {
  id: string
  docId: string
  docType: PartyLedgerDocType
  mode: Exclude<PartyLedgerMode, 'both'>
  date: string
  refNo: string
  type: string
  partyId: string | null
  partyName: string
  narration: string
  debit: number
  credit: number
  balance: number | null
  amount: number
  paid: number
  outstanding: number
  payStatus: string
}

export interface PartyLedgerTotals {
  debit: number
  credit: number
  balance: number | null
  billed: number
  received: number
  payable: number
  paid: number
  outstanding: number
  /** amt_paid on bills that have no receipt/payment voucher. Not treated as a credit. */
  unvouchered: number
  rows: number
  documents: number
}

export interface PartyLedgerClosing {
  partyId: string | null
  partyName: string
  mode: Exclude<PartyLedgerMode, 'both'>
  balance: number
  outstanding: number
}

export interface PartyLedgerResult {
  rows: PartyLedgerRow[]
  totals: PartyLedgerTotals
  /** One closing per party, as of the To date. Not the last visible row. */
  closings: PartyLedgerClosing[]
  /** Which bills are covered so far. Calculated, never written back onto bills. */
  settlements: PartySettlement[]
  /** Bills marked paid in the bill, with no receipt/payment voucher. Not posted as credit. */
  warnings: string[]
}

export interface PartySettlement {
  partyId: string | null
  partyName: string
  mode: Exclude<PartyLedgerMode, 'both'>
  headline: string
  advance: number
  lines: SettlementLine[]
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

function invoiceDocKind(inv: Invoice) {
  return String(inv.doc_type || 'INVOICE').toUpperCase()
}

function customerDocLabel(inv: Invoice) {
  const kind = invoiceDocKind(inv)
  if (kind === 'CREDIT_NOTE') return 'Credit Note'
  if (kind === 'DEBIT_NOTE') return 'Debit Note'
  if (kind === 'BILL_OF_SUPPLY') return 'Bill of Supply'
  if (kind === 'DELIVERY_CHALLAN') return 'Delivery Challan'
  return 'Invoice'
}

export function normalizePartyName(name: string | null | undefined) {
  return normalizePartyNameShared(name)
}

function hasRole(party: Party, mode: PartyLedgerMode) {
  if (mode === 'both') return true
  return party.roles.includes(mode)
}

function matchesParty(
  recordPartyId: string | null | undefined,
  recordPartyName: string,
  filters: PartyLedgerFilters,
) {
  if (!filters.partyId && !filters.partyName) return true
  if (filters.partyId && recordPartyId === filters.partyId) return true
  if (!filters.partyName) return false
  return normalizePartyName(recordPartyName) === normalizePartyName(filters.partyName)
}

function inDateRange(date: string, filters: PartyLedgerFilters) {
  const from = filters.month ? `${filters.month}-01` : filters.from
  const to = filters.month ? `${filters.month}-31` : filters.to
  if (from && date < from) return false
  if (to && date > to) return false
  return true
}

/** Prefer recorded payment date, then PAY/RECEIPT voucher date, else bill date. */
export function resolvePaymentLedgerDate(
  docId: string,
  billDate: string,
  lastPaymentDate?: string | null,
  vouchers?: Voucher[],
): string {
  const stored = String(lastPaymentDate || '').trim()
  if (stored) return stored.slice(0, 10)
  if (vouchers?.length) {
    const payRef = `${docId}_PAY`
    const matches = vouchers
      .filter((v) => !v.is_deleted && v.ref_id === payRef && (v.type === 'PAYMENT' || v.type === 'RECEIPT'))
      .sort((a, b) => b.date.localeCompare(a.date) || (b.updated_at || '').localeCompare(a.updated_at || ''))
    if (matches[0]?.date) return matches[0].date.slice(0, 10)
  }
  return billDate
}

/** Receipt / payment amount from voucher when available (lump-sum safe). */
export function resolvePaymentLedgerAmount(
  docId: string,
  recordedPaid: number,
  mode: 'customer' | 'vendor',
  vouchers?: Voucher[],
): number {
  const payRef = `${docId}_PAY`
  const voucher = vouchers
    ?.filter((v) => !v.is_deleted && v.ref_id === payRef && (v.type === 'PAYMENT' || v.type === 'RECEIPT'))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.updated_at || '').localeCompare(a.updated_at || ''))[0]
  if (!voucher?.entries?.length) return round2(recordedPaid)

  const bankDebit = round2(
    voucher.entries
      .filter((e) => /bank|cash/i.test(e.accountName || '') && (e.debit || 0) > 0)
      .reduce((s, e) => s + (e.debit || 0), 0),
  )
  const bankCredit = round2(
    voucher.entries
      .filter((e) => /bank|cash/i.test(e.accountName || '') && (e.credit || 0) > 0)
      .reduce((s, e) => s + (e.credit || 0), 0),
  )
  const fromVoucher = mode === 'customer' ? bankDebit : bankCredit
  if (fromVoucher > 0) return fromVoucher
  return round2(recordedPaid)
}

function findPayVoucher(docId: string, vouchers?: Voucher[]) {
  const payRef = `${docId}_PAY`
  return vouchers
    ?.filter((v) => !v.is_deleted && v.ref_id === payRef && (v.type === 'PAYMENT' || v.type === 'RECEIPT'))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.updated_at || '').localeCompare(a.updated_at || ''))[0]
}

function findAllocPartsForDoc(docId: string, vouchers?: Voucher[]) {
  if (!vouchers?.length) return [] as ReturnType<typeof parseAllocTag>
  const own = parseAllocTag(findPayVoucher(docId, vouchers)?.narration || '')
  if (own.length) return own
  for (const v of vouchers) {
    if (v.is_deleted || (v.type !== 'PAYMENT' && v.type !== 'RECEIPT')) continue
    const parts = parseAllocTag(v.narration || '')
    if (parts.some((p) => p.id === docId)) return parts
  }
  return []
}

/** Clear lump / settlement text for party statements */
export function resolvePaymentLedgerNarration(opts: {
  docId: string
  billNo: string
  paid: number
  billAmount: number
  voucherTotal: number
  mode: 'customer' | 'vendor'
  billNotes?: string
  vouchers?: Voucher[]
}): string {
  const verb = opts.mode === 'customer' ? 'Received' : 'Paid'
  const writeOffMatch = (opts.billNotes || '').match(/\[Write-off:\s*₹?([\d,.]+)\s*—\s*([^\]]+)\]/i)
    || (opts.billNotes || '').match(/\[Write-off:\s*₹?([\d,.]+)\]/i)
  const writeOffNote = writeOffMatch
    ? writeOffMatch[2]
      ? ` Includes ${writeOffMatch[2].trim()} ₹${writeOffMatch[1]}.`
      : ` Includes write-off ₹${writeOffMatch[1]}.`
    : /write-off/i.test(opts.billNotes || '')
      ? ' Includes write-off.'
      : ''

  const allocParts = findAllocPartsForDoc(opts.docId, opts.vouchers)
  if (allocParts.length > 1) {
    const breakdown = allocParts
      .map((p) => `${p.billNo} ₹${p.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
      .join(' + ')
    const lumpTotal = round2(allocParts.reduce((s, p) => s + p.amount, 0))
    const thisPart = allocParts.find((p) => p.id === opts.docId)
    if (thisPart && thisPart.id !== allocParts[0].id) {
      return `Part of lump ${verb.toLowerCase()} ₹${lumpTotal.toLocaleString('en-IN')} (${breakdown}) — this bill ₹${thisPart.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.${writeOffNote}`
    }
    return `${verb} ₹${Math.max(opts.voucherTotal, lumpTotal).toLocaleString('en-IN')} lump · ${breakdown}.${writeOffNote}`
  }

  if (opts.voucherTotal > opts.paid + 0.01 || opts.paid > opts.billAmount + 0.01) {
    return `${verb} ₹${Math.max(opts.voucherTotal, opts.paid).toLocaleString('en-IN')} against ${opts.billNo} (lump sum).${writeOffNote}`
  }
  return `${verb} against ${opts.billNo}.${writeOffNote}`
}

function compareLedgerRows(a: Omit<PartyLedgerRow, 'balance'>, b: Omit<PartyLedgerRow, 'balance'>) {
  const byDate = a.date.localeCompare(b.date)
  if (byDate !== 0) return byDate
  const byRef = a.refNo.localeCompare(b.refNo)
  if (byRef !== 0) return byRef
  const aBill = a.id.endsWith(':bill')
  const bBill = b.id.endsWith(':bill')
  if (aBill && !bBill) return -1
  if (!aBill && bBill) return 1
  return a.id.localeCompare(b.id)
}

function inAmountRange(amount: number, outstanding: number, filters: PartyLedgerFilters) {
  if (filters.minAmount != null && amount < filters.minAmount) return false
  if (filters.maxAmount != null && amount > filters.maxAmount) return false
  if (filters.minOutstanding != null && outstanding < filters.minOutstanding) return false
  if (filters.maxOutstanding != null && outstanding > filters.maxOutstanding) return false
  return true
}

function statementAsOf(filters: PartyLedgerFilters) {
  if (filters.month) return `${filters.month}-31`
  return filters.to || ''
}

/** What Sundry Debtors (GL) still cannot explain after khata, opening, and open advances. 0 means they tie. */
export function debtorControlGap(opts: {
  glNet: number
  opening: number
  khataBalance: number
  openAdvances: number
}) {
  return round2(opts.glNet - (opts.khataBalance + opts.opening + opts.openAdvances))
}

function partyGroupKey(row: Omit<PartyLedgerRow, 'balance'>) {
  const party = row.partyId || normalizePartyName(row.partyName)
  return `${row.mode}:${party}`
}

interface FifoBillMeta {
  date: string
  refNo: string
  amount: number
  remaining: number
  locked: boolean
  kind: 'opening' | 'bill'
  partyId: string | null
  partyName: string
  mode: Exclude<PartyLedgerMode, 'both'>
}

interface FifoAllocState {
  billOrder: string[]
  billRemaining: Map<string, number>
  creditPool: number
  onacctPool: number
  lockedBills: Set<string>
  billMeta: Map<string, FifoBillMeta>
}

function createFifoState(): FifoAllocState {
  return {
    billOrder: [],
    billRemaining: new Map(),
    creditPool: 0,
    onacctPool: 0,
    lockedBills: new Set(),
    billMeta: new Map(),
  }
}

function markRemaining(state: FifoAllocState, billId: string, remaining: number) {
  const meta = state.billMeta.get(billId)
  if (meta) meta.remaining = remaining
}

function applyFifoCredits(state: FifoAllocState) {
  while (state.creditPool > 0.01 && state.billOrder.length > 0) {
    const billId = state.billOrder[0]
    const remaining = state.billRemaining.get(billId) || 0
    const applied = Math.min(state.creditPool, remaining)
    const nextRemaining = round2(remaining - applied)
    state.creditPool = round2(state.creditPool - applied)
    if (nextRemaining <= 0.01) {
      state.billRemaining.delete(billId)
      state.billOrder.shift()
      markRemaining(state, billId, 0)
    } else {
      state.billRemaining.set(billId, nextRemaining)
      markRemaining(state, billId, nextRemaining)
    }
  }
}

function applyOnacct(state: FifoAllocState) {
  let guard = 0
  while (state.onacctPool > 0.01 && guard < 10000) {
    guard += 1
    const billId = state.billOrder.find((id) => !state.lockedBills.has(id))
    if (!billId) break
    const remaining = state.billRemaining.get(billId) || 0
    const applied = Math.min(state.onacctPool, remaining)
    const nextRemaining = round2(remaining - applied)
    state.onacctPool = round2(state.onacctPool - applied)
    if (nextRemaining <= 0.01) {
      state.billRemaining.delete(billId)
      const index = state.billOrder.indexOf(billId)
      if (index >= 0) state.billOrder.splice(index, 1)
      markRemaining(state, billId, 0)
    } else {
      state.billRemaining.set(billId, nextRemaining)
      markRemaining(state, billId, nextRemaining)
    }
  }
}

function addBillToFifo(state: FifoAllocState, billId: string, amount: number, locked = false) {
  if (amount <= 0.01) return
  if (locked) state.lockedBills.add(billId)
  state.billOrder.push(billId)
  state.billRemaining.set(billId, round2(amount))
  applyFifoCredits(state)
  applyOnacct(state)
}

function addCreditToFifo(state: FifoAllocState, amount: number) {
  if (amount <= 0.01) return
  state.creditPool = round2(state.creditPool + amount)
  applyFifoCredits(state)
}

function addOnacctCredit(state: FifoAllocState, amount: number) {
  if (amount <= 0.01) return
  state.onacctPool = round2(state.onacctPool + amount)
  applyOnacct(state)
}

function partyOutstandingFromFifo(state: FifoAllocState) {
  return round2(state.billOrder.reduce((sum, billId) => sum + (state.billRemaining.get(billId) || 0), 0))
}

function billOutstandingFromFifo(state: FifoAllocState, billId: string) {
  return round2(state.billRemaining.get(billId) || 0)
}

function payStatusFromOutstanding(docAmount: number, outstanding: number) {
  if (outstanding <= 0.01) return 'PAID'
  if (outstanding < docAmount - 0.01) return 'PARTIAL'
  return 'UNPAID'
}

/** Bills raise FIFO remaining; receipts/payments/write-offs/open advances reduce it. On-account cash skips locked-month bills. */
function applyRowToFifo(
  fifo: FifoAllocState,
  row: Omit<PartyLedgerRow, 'balance'>,
  lockedBillIds: Set<string>,
) {
  const isOpening = row.id.endsWith('-opening')
  const isBillRow = row.id.endsWith(':bill') || isOpening
  const isOnacct = row.id.endsWith(':onacct')
  const isCreditRow = row.id.endsWith(':paid') || row.id.endsWith(':writeoff') || row.id.endsWith(':adv') || row.id.includes(':apply:')

  if (isBillRow) {
    const locked = lockedBillIds.has(row.id)
    const amount = row.mode === 'customer' ? (row.debit > 0 ? row.debit : 0) : (row.credit > 0 ? row.credit : 0)
    if (amount > 0) {
      fifo.billMeta.set(row.id, {
        date: row.date,
        refNo: row.refNo,
        amount,
        remaining: amount,
        locked,
        kind: isOpening ? 'opening' : 'bill',
        partyId: row.partyId,
        partyName: row.partyName,
        mode: row.mode,
      })
      addBillToFifo(fifo, row.id, amount, locked)
    } else if (row.mode === 'customer' && row.credit > 0) {
      addCreditToFifo(fifo, row.credit)
    }
    return
  }

  if (isOnacct) {
    const amount = row.mode === 'customer' ? row.credit : row.debit
    if (isLegacyOnAccount(row.narration)) addCreditToFifo(fifo, amount)
    else if (row.mode === 'customer') addOnacctCredit(fifo, row.credit)
    else addCreditToFifo(fifo, row.debit)
    return
  }

  if (isCreditRow) {
    addCreditToFifo(fifo, row.mode === 'customer' ? row.credit : row.debit)
  }
}

function enrichRowsWithBalanceAndOutstanding(
  rows: Omit<PartyLedgerRow, 'balance'>[],
  lockedBillIds: Set<string>,
): PartyLedgerRow[] {
  const balanceByGroup = new Map<string, number>()
  const fifoByGroup = new Map<string, FifoAllocState>()

  const walked = rows.map((row) => {
    const groupKey = partyGroupKey(row)
    const prev = balanceByGroup.get(groupKey) || 0
    const next = row.mode === 'customer'
      ? round2(prev + row.debit - row.credit)
      : round2(prev + row.credit - row.debit)
    balanceByGroup.set(groupKey, next)

    if (!fifoByGroup.has(groupKey)) fifoByGroup.set(groupKey, createFifoState())
    const fifo = fifoByGroup.get(groupKey)!

    const isBillRow = row.id.endsWith(':bill') || row.id.endsWith('-opening')
    const isPaymentRow = row.id.endsWith(':paid') || row.id.endsWith(':writeoff') || row.id.includes(':apply:') || row.id.endsWith(':onacct')

    applyRowToFifo(fifo, row, lockedBillIds)

    let outstanding = row.outstanding
    let payStatus = row.payStatus

    if (isBillRow) {
      outstanding = billOutstandingFromFifo(fifo, row.id)
      payStatus = payStatusFromOutstanding(row.amount, outstanding)
    } else if (isPaymentRow) {
      outstanding = partyOutstandingFromFifo(fifo)
      payStatus = outstanding <= 0.01 ? 'PAID' : 'PARTIAL'
    }
    // Advance rows keep remaining-as-outstanding from build; they still feed FIFO above.

    return { ...row, balance: next, outstanding, payStatus }
  })

  // Historical status: use running FIFO after each row (Tally/Zoho style).
  // Do not overwrite earlier bills with final outstanding.
  return walked
}

/** Closing is each party's last balance on or before To — summed. An empty month does not become zero. */
function groupClosings(
  rows: PartyLedgerRow[],
  filters: PartyLedgerFilters,
  lockedBillIds: Set<string>,
): { closings: PartyLedgerClosing[]; settlements: PartySettlement[] } {
  const asOf = statementAsOf(filters)
  const last = new Map<string, PartyLedgerRow>()
  const fifoByGroup = new Map<string, FifoAllocState>()
  const order: string[] = []

  for (const row of rows) {
    const key = partyGroupKey(row)
    if (!fifoByGroup.has(key)) {
      fifoByGroup.set(key, createFifoState())
      order.push(key)
    }
    applyRowToFifo(fifoByGroup.get(key)!, row, lockedBillIds)
    if (asOf && row.date > asOf) continue
    last.set(key, row)
  }

  const closings = order.map((key) => {
    const row = last.get(key)
    const sample = row || rows.find((r) => partyGroupKey(r) === key)!
    return {
      partyId: sample.partyId,
      partyName: sample.partyName,
      mode: sample.mode,
      balance: row?.balance ?? 0,
      outstanding: round2(partyOutstandingFromFifo(fifoByGroup.get(key)!)),
    }
  })

  const settlements = order.map((key) => {
    const state = fifoByGroup.get(key)!
    const sample = last.get(key) || rows.find((r) => partyGroupKey(r) === key)!
    const lines = [...state.billMeta.values()]
      .sort((a, b) => a.date.localeCompare(b.date) || a.refNo.localeCompare(b.refNo))
      .map((line) => ({
        date: line.date,
        refNo: line.refNo,
        amount: line.amount,
        remaining: line.remaining,
        locked: line.locked,
        kind: line.kind,
      }))
    const advance = round2(state.creditPool + state.onacctPool)
    return {
      partyId: sample.partyId,
      partyName: sample.partyName,
      mode: sample.mode,
      advance,
      lines,
      headline: settlementHeadline(lines, advance),
    }
  })

  return { closings, settlements }
}

function voucherBankCash(v: Voucher, mode: 'customer' | 'vendor') {
  if (mode === 'customer') {
    return round2(
      (v.entries || [])
        .filter((e) => /bank|cash/i.test(e.accountName || '') && (e.debit || 0) > 0)
        .reduce((s, e) => s + (e.debit || 0), 0),
    )
  }
  return round2(
    (v.entries || [])
      .filter((e) => /bank|cash/i.test(e.accountName || '') && (e.credit || 0) > 0)
      .reduce((s, e) => s + (e.credit || 0), 0),
  )
}

function voucherWriteOffAmount(v: Voucher) {
  return round2(
    (v.entries || [])
      .filter((e) => /round\s*off/i.test(e.accountName || ''))
      .reduce((s, e) => s + Math.max(e.debit || 0, e.credit || 0), 0),
  )
}

/** What the receipt actually posted to the party control account. Write-off stays included. */
function voucherControlAmount(v: Voucher, mode: 'customer' | 'vendor') {
  if (mode === 'customer') {
    const credit = round2(
      (v.entries || [])
        .filter((e) => /debtor/i.test(e.accountName || ''))
        .reduce((s, e) => s + (e.credit || 0), 0),
    )
    if (credit > 0.01) return credit
  } else {
    const debit = round2(
      (v.entries || [])
        .filter((e) => /creditor/i.test(e.accountName || ''))
        .reduce((s, e) => s + (e.debit || 0), 0),
    )
    if (debit > 0.01) return debit
  }
  return round2(voucherBankCash(v, mode) + voucherWriteOffAmount(v))
}

function parsePayRef(refId: string | null | undefined): string | null {
  const ref = String(refId || '')
  if (!ref.endsWith('_PAY')) return null
  return ref.slice(0, -4) || null
}

export function buildPartyLedger(
  invoices: Invoice[],
  purchases: Purchase[],
  filters: PartyLedgerFilters,
  vouchers?: Voucher[],
  advances: PartyAdvance[] = [],
  extras?: { parties?: Party[]; lockedSalesMonths?: string[] },
): PartyLedgerResult {
  const entries: Omit<PartyLedgerRow, 'balance'>[] = []
  const seenDocs = new Set<string>()
  const invoiceById = new Map(invoices.map((i) => [i.id, i]))
  const purchaseById = new Map(purchases.map((p) => [p.id, p]))
  const billsCoveredByVoucher = new Set<string>()
  const lockedMonths = new Set(extras?.lockedSalesMonths || [])
  const lockedBillIds = new Set<string>()
  const openingDate = (party: Party) => (party.opening_date || '2000-04-01').slice(0, 10)

  for (const party of extras?.parties || []) {
    if (party.firm_id !== filters.firmId || party.is_deleted) continue
    if (!matchesParty(party.id, party.name, filters)) continue
    const receivable = round2(party.opening_receivable || 0)
    if (receivable > 0.01 && (filters.mode === 'customer' || filters.mode === 'both')) {
      entries.push({
        id: `${party.id}:cust-opening`,
        docId: party.id,
        docType: 'opening',
        mode: 'customer',
        date: openingDate(party),
        refNo: 'OPENING',
        type: 'Opening',
        partyId: party.id,
        partyName: party.name,
        narration: 'Opening receivable — purana baaki, bill nahi',
        debit: receivable,
        credit: 0,
        amount: receivable,
        paid: 0,
        outstanding: receivable,
        payStatus: 'UNPAID',
      })
    }
    const payable = round2(party.opening_payable || 0)
    if (payable > 0.01 && (filters.mode === 'vendor' || filters.mode === 'both')) {
      entries.push({
        id: `${party.id}:vend-opening`,
        docId: party.id,
        docType: 'opening',
        mode: 'vendor',
        date: openingDate(party),
        refNo: 'OPENING',
        type: 'Opening',
        partyId: party.id,
        partyName: party.name,
        narration: 'Opening payable — purana baaki, bill nahi',
        debit: 0,
        credit: payable,
        amount: payable,
        paid: 0,
        outstanding: payable,
        payStatus: 'UNPAID',
      })
    }
  }

  // ── Bill rows (invoice / purchase) ──────────────────────────────────────
  if (filters.mode === 'customer' || filters.mode === 'both') {
    for (const inv of invoices) {
      if (inv.firm_id !== filters.firmId || !isInvoiceActive(inv)) continue
      if (!isCustomerDebitDoc(inv) && !isCustomerCreditDoc(inv)) continue
      if (!matchesParty(inv.party_id, inv.party_name, filters)) continue

      const amount = round2(inv.grand_total)
      const paid = round2(inv.amt_paid)
      const isCreditNote = isCustomerCreditDoc(inv)
      const docOutstanding = isCreditNote ? round2(-amount) : round2(Math.max(0, amount - Math.min(paid, amount)))
      const filterOutstanding = Math.abs(docOutstanding)
      if (filters.pendingOnly && filterOutstanding <= 0.01) continue
      if (!inAmountRange(amount, filterOutstanding, filters)) continue

      seenDocs.add(`invoice:${inv.id}`)
      const docLabel = customerDocLabel(inv)
      const base = {
        docId: inv.id,
        docType: 'invoice' as const,
        mode: 'customer' as const,
        date: inv.date,
        refNo: inv.bill_no,
        partyId: inv.party_id,
        partyName: inv.party_name || 'Unknown',
        amount,
        paid,
        outstanding: docOutstanding,
        payStatus: inv.pay_status,
      }

      entries.push({
        ...base,
        id: `${inv.id}:bill`,
        type: docLabel,
        narration: isCreditNote ? `Credit note to ${base.partyName}` : `${docLabel} to ${base.partyName}`,
        debit: isCreditNote ? 0 : amount,
        credit: isCreditNote ? amount : 0,
      })
      if (!isCreditNote && lockedMonths.has(String(inv.date || '').slice(0, 7))) {
        lockedBillIds.add(`${inv.id}:bill`)
      }
    }
  }

  if (filters.mode === 'vendor' || filters.mode === 'both') {
    for (const pur of purchases) {
      const billDate = pur.received_date || pur.date
      if (pur.firm_id !== filters.firmId || pur.is_deleted) continue
      if (!matchesParty(pur.supplier_id, pur.supplier_name, filters)) continue

      const amount = round2(pur.grand_total)
      const paid = round2(pur.amt_paid)
      const outstanding = round2(Math.max(0, amount - Math.min(paid, amount)))
      if (filters.pendingOnly && outstanding <= 0.01) continue
      if (!inAmountRange(amount, outstanding, filters)) continue

      seenDocs.add(`purchase:${pur.id}`)
      const base = {
        docId: pur.id,
        docType: 'purchase' as const,
        mode: 'vendor' as const,
        date: billDate,
        refNo: pur.bill_no || pur.id.slice(0, 8),
        partyId: pur.supplier_id,
        partyName: pur.supplier_name || 'Unknown',
        amount,
        paid,
        outstanding,
        payStatus: pur.pay_status,
      }

      entries.push({
        ...base,
        id: `${pur.id}:bill`,
        type: 'Purchase',
        narration: `Payable to ${base.partyName}`,
        debit: 0,
        credit: amount,
      })
    }
  }

  // ── Payment rows from actual RECEIPT/PAYMENT vouchers (cash + voucher date) ──
  const activeVouchers = (vouchers || []).filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
  for (const v of activeVouchers) {
    if (isOnAccountVoucher(v)) continue
    const primaryId = parsePayRef(v.ref_id)
    const allocParts = parseAllocTag(v.narration || '')
    const mode: 'customer' | 'vendor' = v.type === 'RECEIPT' ? 'customer' : 'vendor'
    if (filters.mode !== 'both' && filters.mode !== mode) continue

    let partyId: string | null = null
    let partyName = ''
    let refNo = ''
    let docId = primaryId || v.id
    let coveredIds: string[] = []

    if (mode === 'customer') {
      const primary = primaryId ? invoiceById.get(primaryId) : undefined
      const allocInvs = allocParts
        .map((p) => invoiceById.get(p.id))
        .filter((x): x is Invoice => !!x)
      const livePrimary = primary && isInvoiceActive(primary) ? primary : undefined
      const liveAlloc = allocInvs.filter((inv) => isInvoiceActive(inv))
      const sample = livePrimary || liveAlloc[0]
      if (!sample) continue
      if (sample.firm_id !== filters.firmId) continue
      if (!matchesParty(sample.party_id, sample.party_name, filters)) continue
      partyId = sample.party_id
      partyName = sample.party_name || 'Unknown'
      if (allocParts.length) {
        coveredIds = allocParts
          .map((p) => p.id)
          .filter((id) => {
            const inv = invoiceById.get(id)
            return !!inv && isInvoiceActive(inv)
          })
      } else if (livePrimary && primaryId) {
        coveredIds = [primaryId]
      }
      const billNos = coveredIds
        .map((id) => invoiceById.get(id)?.bill_no || id.slice(0, 8))
        .join(', ')
      refNo = coveredIds.length > 1 ? `LUMP-${(primaryId || v.id).slice(0, 6)}` : (livePrimary?.bill_no || billNos || v.voucher_no)
      docId = primaryId || sample.id
    } else {
      const primary = primaryId ? purchaseById.get(primaryId) : undefined
      const allocPurs = allocParts
        .map((p) => purchaseById.get(p.id))
        .filter((x): x is Purchase => !!x)
      const livePrimary = primary && !primary.is_deleted ? primary : undefined
      const liveAlloc = allocPurs.filter((pur) => !pur.is_deleted)
      const sample = livePrimary || liveAlloc[0]
      if (!sample || sample.firm_id !== filters.firmId) continue
      if (!matchesParty(sample.supplier_id, sample.supplier_name, filters)) continue
      partyId = sample.supplier_id
      partyName = sample.supplier_name || 'Unknown'
      if (allocParts.length) {
        coveredIds = allocParts
          .map((p) => p.id)
          .filter((id) => {
            const pur = purchaseById.get(id)
            return !!pur && !pur.is_deleted
          })
      } else if (livePrimary && primaryId) {
        coveredIds = [primaryId]
      }
      const billNos = coveredIds
        .map((id) => purchaseById.get(id)?.bill_no || id.slice(0, 8))
        .join(', ')
      refNo = coveredIds.length > 1 ? `LUMP-${(primaryId || v.id).slice(0, 6)}` : (livePrimary?.bill_no || billNos || v.voucher_no)
      docId = primaryId || sample.id
    }

    for (const id of coveredIds) billsCoveredByVoucher.add(`${mode}:${id}`)

    const cash = voucherBankCash(v, mode)
    const writeOff = voucherWriteOffAmount(v)
    const payDate = (v.date || '').slice(0, 10)
    if (cash <= 0.01 && writeOff <= 0.01) continue

    const breakdown = allocParts.length > 1
      ? allocParts
        .map((p) => `${p.billNo} ₹${p.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
        .join(' + ')
      : ''

    if (cash > 0.01) {
      const narration = breakdown
        ? `${mode === 'customer' ? 'Received' : 'Paid'} ₹${cash.toLocaleString('en-IN')} · ${breakdown}`
        : `${mode === 'customer' ? 'Received' : 'Paid'} ₹${cash.toLocaleString('en-IN')}${refNo ? ` against ${refNo}` : ''}`
      entries.push({
        id: `${v.id}:paid`,
        docId,
        docType: mode === 'customer' ? 'invoice' : 'purchase',
        mode,
        date: payDate,
        refNo,
        type: mode === 'customer' ? 'Receipt' : 'Payment',
        partyId,
        partyName,
        narration,
        debit: mode === 'vendor' ? cash : 0,
        credit: mode === 'customer' ? cash : 0,
        amount: cash,
        paid: cash,
        outstanding: 0,
        payStatus: 'PAID',
      })
    }

    if (writeOff > 0.01) {
      entries.push({
        id: `${v.id}:writeoff`,
        docId,
        docType: mode === 'customer' ? 'invoice' : 'purchase',
        mode,
        date: payDate,
        refNo,
        type: 'Write-off',
        partyId,
        partyName,
        narration: `Settlement / write-off ₹${writeOff.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        debit: mode === 'vendor' ? writeOff : 0,
        credit: mode === 'customer' ? writeOff : 0,
        amount: writeOff,
        paid: writeOff,
        outstanding: 0,
        payStatus: 'PAID',
      })
    }
  }

  for (const v of vouchers || []) {
    if (!isOnAccountVoucher(v)) continue
    const parsed = parseOnAccountRef(v.ref_id)
    if (!parsed) continue
    if (filters.mode !== 'both' && filters.mode !== parsed.mode) continue
    const cash = voucherControlAmount(v, parsed.mode)
    if (cash <= 0.01) continue
    const party = (extras?.parties || []).find((item) => item.id === parsed.partyId && item.firm_id === filters.firmId)
    const partyName = party?.name || parsed.partyId
    if (!matchesParty(parsed.partyId, partyName, filters)) continue
    entries.push({
      id: `${v.id}:onacct`,
      docId: parsed.partyId,
      docType: 'on_account',
      mode: parsed.mode,
      date: String(v.date || '').slice(0, 10),
      refNo: v.voucher_no || 'ONACCT',
      type: 'On account',
      partyId: parsed.partyId,
      partyName,
      narration: v.narration || 'On account',
      debit: parsed.mode === 'vendor' ? cash : 0,
      credit: parsed.mode === 'customer' ? cash : 0,
      amount: cash,
      paid: cash,
      outstanding: 0,
      payStatus: 'PAID',
    })
  }

  const warnings: string[] = []
  let unvouchered = 0
  for (const adv of advances) {
    if (adv.firm_id !== filters.firmId || adv.is_deleted || adv.status === 'reversed') continue
    for (const app of adv.applications || []) {
      if (round2(app.amount) <= 0.01) continue
      if (app.bill_kind === 'purchase') billsCoveredByVoucher.add(`vendor:${app.bill_id}`)
      else billsCoveredByVoucher.add(`customer:${app.bill_id}`)
    }
  }
  const warnUnvouchered = (label: string, billNo: string, paid: number) => {
    unvouchered = round2(unvouchered + paid)
    warnings.push(`${label} ${billNo}: ₹${paid.toLocaleString('en-IN')} bill par paid hai, lekin voucher nahi. Repair Payments se banao. Yeh paisa credit mat samjho.`)
  }

  if (filters.mode === 'customer' || filters.mode === 'both') {
    for (const inv of invoices) {
      if (inv.firm_id !== filters.firmId || !isInvoiceActive(inv) || isCustomerCreditDoc(inv)) continue
      if (!isCustomerDebitDoc(inv)) continue
      if (!matchesParty(inv.party_id, inv.party_name, filters)) continue
      const paid = round2(inv.amt_paid)
      if (paid <= 0.01) continue
      if (billsCoveredByVoucher.has(`customer:${inv.id}`)) continue
      warnUnvouchered('Invoice', inv.bill_no, paid)
    }
  }

  if (filters.mode === 'vendor' || filters.mode === 'both') {
    for (const pur of purchases) {
      if (pur.firm_id !== filters.firmId || pur.is_deleted) continue
      if (!matchesParty(pur.supplier_id, pur.supplier_name, filters)) continue
      const paid = round2(pur.amt_paid)
      if (paid <= 0.01) continue
      if (billsCoveredByVoucher.has(`vendor:${pur.id}`)) continue
      warnUnvouchered('Purchase', pur.bill_no || pur.id.slice(0, 8), paid)
    }
  }

  for (const adv of advances) {
    if (adv.firm_id !== filters.firmId || adv.is_deleted || adv.status === 'reversed') continue
    const rem = round2(adv.remaining)
    if (rem <= 0.01 && filters.pendingOnly) continue
    const mode = adv.direction === 'in' ? 'customer' as const : 'vendor' as const
    if (filters.mode !== 'both' && filters.mode !== mode) continue
    if (!matchesParty(adv.party_id, adv.party_name, filters)) continue

    if (rem > 0.01 && inAmountRange(adv.amount, rem, filters)) {
      seenDocs.add(`advance:${adv.id}`)
      entries.push({
        id: `${adv.id}:adv`,
        docId: adv.id,
        docType: 'advance',
        mode,
        date: adv.date,
        refNo: `ADV-${adv.id.slice(0, 6)}`,
        type: adv.direction === 'in' ? 'Customer Advance' : 'Vendor Advance',
        partyId: adv.party_id,
        partyName: adv.party_name || 'Unknown',
        narration: adv.narration
          ? `Advance open ₹${rem.toLocaleString('en-IN')} — ${adv.narration}`
          : `Advance open ₹${rem.toLocaleString('en-IN')} (of ₹${round2(adv.amount).toLocaleString('en-IN')})`,
        debit: adv.direction === 'out' ? rem : 0,
        credit: adv.direction === 'in' ? rem : 0,
        amount: round2(adv.amount),
        paid: round2(adv.amount - rem),
        outstanding: rem,
        payStatus: adv.status.toUpperCase(),
      })
    }

    for (const app of adv.applications || []) {
      const applied = round2(app.amount)
      if (applied <= 0.01) continue
      const appMode = app.bill_kind === 'purchase' ? 'vendor' as const : 'customer' as const
      if (filters.mode !== 'both' && filters.mode !== appMode) continue
      if (appMode === 'customer') billsCoveredByVoucher.add(`customer:${app.bill_id}`)
      else billsCoveredByVoucher.add(`vendor:${app.bill_id}`)
      entries.push({
        id: `${adv.id}:apply:${app.bill_id}`,
        docId: app.bill_id,
        docType: app.bill_kind === 'purchase' ? 'purchase' : 'invoice',
        mode: appMode,
        date: app.date || adv.date,
        refNo: app.bill_no || `ADV-${adv.id.slice(0, 6)}`,
        type: 'Advance Applied',
        partyId: adv.party_id,
        partyName: adv.party_name || 'Unknown',
        narration: `Advance applied to ${app.bill_no || 'bill'} ₹${applied.toLocaleString('en-IN')}`,
        debit: appMode === 'vendor' ? applied : 0,
        credit: appMode === 'customer' ? applied : 0,
        amount: applied,
        paid: applied,
        outstanding: 0,
        payStatus: 'PAID',
      })
    }
  }

  const sorted = entries.sort(compareLedgerRows)
  const enriched = enrichRowsWithBalanceAndOutstanding(sorted, lockedBillIds)
  const rows = enriched.filter((row) => inDateRange(row.date, filters))
  const grouped = groupClosings(enriched, filters, lockedBillIds)
  const closings = grouped.closings

  const totals = rows.reduce<PartyLedgerTotals>(
    (acc, row) => {
      acc.debit = round2(acc.debit + row.debit)
      acc.credit = round2(acc.credit + row.credit)
      if (row.mode === 'customer' && row.id.endsWith(':bill') && row.debit > 0) acc.billed = round2(acc.billed + row.debit)
      if (row.mode === 'customer' && (row.type.includes('Receipt') || row.type === 'On account')) acc.received = round2(acc.received + row.credit)
      if (row.mode === 'customer' && row.type === 'Write-off') acc.received = round2(acc.received + row.credit)
      if (row.mode === 'vendor' && row.type === 'Purchase') acc.payable = round2(acc.payable + row.amount)
      if (row.mode === 'vendor' && (row.type === 'Payment' || row.type === 'Write-off' || row.type === 'On account') && row.debit > 0) {
        acc.paid = round2(acc.paid + row.debit)
      }
      acc.rows += 1
      return acc
    },
    {
      debit: 0,
      credit: 0,
      balance: 0,
      billed: 0,
      received: 0,
      payable: 0,
      paid: 0,
      outstanding: 0,
      unvouchered: 0,
      rows: 0,
      documents: seenDocs.size,
    },
  )

  totals.balance = round2(closings.reduce((sum, row) => sum + row.balance, 0))
  totals.outstanding = round2(closings.reduce((sum, row) => sum + row.outstanding, 0))
  totals.unvouchered = unvouchered

  return { rows, totals, warnings, closings, settlements: grouped.settlements }
}

export function partyLedgerOptions(
  parties: Party[],
  invoices: Invoice[],
  purchases: Purchase[],
  firmId: string,
  mode: PartyLedgerMode = 'both',
): PartyLedgerPartyOption[] {
  const options = new Map<string, PartyLedgerPartyOption>()

  for (const party of parties) {
    if (party.firm_id !== firmId || party.is_deleted || !hasRole(party, mode)) continue
    const roles = party.roles.filter((role) => role === 'customer' || role === 'vendor') as PartyLedgerMode[]
    options.set(`id:${party.id}`, { id: party.id, name: party.name, roles, source: 'party' })
  }

  const addDocOption = (name: string, role: Exclude<PartyLedgerMode, 'both'>) => {
    const normalized = normalizePartyName(name)
    if (!normalized) return
    if (mode !== 'both' && mode !== role) return
    const hasExisting = [...options.values()].some((opt) => normalizePartyName(opt.name) === normalized)
    if (hasExisting) return
    options.set(`name:${normalized}`, { id: '', name, roles: [role], source: 'document' })
  }

  invoices
    .filter((inv) => inv.firm_id === firmId && isInvoiceActive(inv))
    .forEach((inv) => addDocOption(inv.party_name, 'customer'))

  purchases
    .filter((pur) => pur.firm_id === firmId && !pur.is_deleted)
    .forEach((pur) => addDocOption(pur.supplier_name, 'vendor'))

  return [...options.values()].sort((a, b) => a.name.localeCompare(b.name))
}

