import { defineStore } from 'pinia'
import { ref } from 'vue'
import { db } from '@/data/db'
import { createRepo } from '@/data/repo'
import { uid, nowISO } from '@/data/util'
import { useFirmStore } from './firm'
import { useAccountingStore } from './accounting'
import { logActivity } from '@/services/activityLog'
import { recordInvoiceMovements } from '@/services/inventoryLedger'
import {
  allocateBillNo,
  allocateChallanNo,
  allocateCreditNoteNo,
  allocateDebitNoteNo,
} from '@/services/invoiceNumber'
import { docKind, isDeliveryChallan } from '@/services/invoiceDoc'
import { notifyLocalDirty } from '@/services/localDirty'
import { isInvoiceCancelled, isInvoiceActive } from '@/services/invoiceStatus'
import {
  allocateCustomerReceipt,
  allocationAppliedTotal,
  buildAllocTag,
  formatAllocBreakdown,
  parseAllocTag,
  payStatusFromPaid,
  settleReasonLabel,
  normalizePartyName,
  partyDisplayName,
  type PaymentAllocMode,
  type PaymentExcessAction,
  type PaymentSettleReason,
} from '@/services/partyPaymentAllocation'
import { allocatedReceiptOnBill, findCoveringPayVouchers, planInvoicePaymentClear } from '@/services/paymentReversal'
import { resolvePaymentClearAction } from '@/services/paymentClear'
import { isSalesMonthLocked, salesMonthLockMessage, salesPeriodFromDate } from '@/services/salesMonthLock'
import { usePartyAdvanceStore } from '@/stores/partyAdvances'
import type { Invoice } from '@/types/models'

export interface RecordInvoicePaymentOpts {
  mode?: PaymentAllocMode
  excessAction?: PaymentExcessAction
  settleReason?: PaymentSettleReason
  paymentAccount?: string
  utr?: string
}

const repo = createRepo<Invoice>(db.invoices)
const plain = <X>(o: X): X => JSON.parse(JSON.stringify(o))
let addQueue = Promise.resolve()
const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100

async function canonicalPartyLabel(
  firmId: string,
  partyId: string | null | undefined,
  name: string,
): Promise<{ name: string; kind: 'firm' | 'individual' }> {
  let kind: 'firm' | 'individual' | undefined
  if (partyId) {
    const party = await db.parties.get(partyId)
    if (party && !party.is_deleted) kind = party.party_kind
  }
  if (!kind) {
    const key = normalizePartyName(name)
    if (key) {
      const parties = await db.parties.where('firm_id').equals(firmId).toArray()
      const match = parties.find((p) => !p.is_deleted && normalizePartyName(p.name) === key)
      kind = match?.party_kind
    }
  }
  const resolved = kind === 'individual' ? 'individual' : 'firm'
  return { name: partyDisplayName(name, resolved), kind: resolved }
}

async function assertSalesMonthWritable(firmId: string, ...dates: Array<string | undefined | null>) {
  const firm = await db.firms.get(firmId)
  for (const d of dates) {
    if (isSalesMonthLocked(firm, d)) {
      throw new Error(salesMonthLockMessage(salesPeriodFromDate(d) || String(d || '')))
    }
  }
}

async function hasCoveringPayVoucher(billId: string, firmId: string) {
  const vouchers = await db.vouchers
    .where('firm_id')
    .equals(firmId)
    .filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
    .toArray()
  return findCoveringPayVouchers(billId, vouchers).length > 0
}

async function syncReceiptVoucher(invoice: Invoice) {
  const accounting = useAccountingStore()
  const paid = money(Math.max(invoice.amt_paid || 0, 0))
  // Never delete an old receipt. A missing voucher can be added; a saved one stays.
  if (paid <= 0) return
  if (await hasCoveringPayVoucher(invoice.id, invoice.firm_id)) return
  await accounting.postPaymentVoucher(
    invoice.id,
    'invoice',
    paid,
    false,
    0,
    invoice.last_payment_date || invoice.date,
    'Recorded on invoice save',
    'Bank Account (Primary)',
    { replace: false },
  )
}

async function reverseInvoiceEffects(invoice: Invoice) {
  const accounting = useAccountingStore()
  await accounting.reversePaymentShareForBill(invoice.id)
  await accounting.reverseLedgerByRef(invoice.id)
  await recordInvoiceMovements({ ...invoice, is_deleted: true, cancelled_at: invoice.cancelled_at || nowISO() })
}

async function restoreInvoiceEffects(invoice: Invoice) {
  const accounting = useAccountingStore()
  await accounting.postSaleToLedger(invoice)
  if (!(await hasCoveringPayVoucher(invoice.id, invoice.firm_id))) {
    await syncReceiptVoucher(invoice)
  }
  await recordInvoiceMovements(invoice)
}

export const useInvoiceStore = defineStore('invoices', () => {
  const list = ref<Invoice[]>([])
  const loaded = ref(false)

  async function load() {
    const firm = useFirmStore()
    list.value = await repo.all(firm.activeFirmId)
    loaded.value = true
    const allForSeq = firm.activeFirmId
      ? await db.invoices.where('firm_id').equals(firm.activeFirmId).toArray()
      : []
    await firm.syncBillSequence(firm.activeFirmId, allForSeq)
  }

  async function add(
    data: Omit<Invoice, 'id' | 'firm_id' | 'created_at' | 'updated_at' | 'is_deleted' | '_dirty'>,
    useAutoNumber = true,
  ): Promise<Invoice> {
    const run = async (): Promise<Invoice> => {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    const accounting = useAccountingStore()

    if (!firmId) throw new Error('Active firm required')
    await assertSalesMonthWritable(firmId, data.date)
    const partyLabel = await canonicalPartyLabel(firmId, data.party_id, data.party_name)

    let rec!: Invoice
    await db.transaction('rw', db.firms, db.invoices, async () => {
      const firm = await db.firms.get(firmId)
      if (!firm) throw new Error('Active firm required')
      if (isSalesMonthLocked(firm, data.date)) {
        throw new Error(salesMonthLockMessage(salesPeriodFromDate(data.date)))
      }
      const invoices = await db.invoices.where('firm_id').equals(firmId).toArray()
      const payload = { ...data }

      if (useAutoNumber) {
        if (isDeliveryChallan(payload)) {
          const { billNo } = allocateChallanNo(firm, invoices, payload.date)
          payload.bill_no = billNo
        } else if (docKind(payload) === 'CREDIT_NOTE') {
          const { billNo, nextSequenceAfter } = allocateCreditNoteNo(firm, invoices, payload.date)
          payload.bill_no = billNo
          await db.firms.put(plain({
            ...firm,
            cn_prefix: firm.cn_prefix || 'CN',
            next_cn_no: nextSequenceAfter,
            updated_at: nowISO(),
            _dirty: true,
          }))
        } else if (docKind(payload) === 'DEBIT_NOTE') {
          const { billNo, nextSequenceAfter } = allocateDebitNoteNo(firm, invoices, payload.date)
          payload.bill_no = billNo
          await db.firms.put(plain({
            ...firm,
            dn_prefix: firm.dn_prefix || 'DN',
            next_dn_no: nextSequenceAfter,
            updated_at: nowISO(),
            _dirty: true,
          }))
        } else {
          const { billNo, nextSequenceAfter } = allocateBillNo(firm, invoices, payload.date)
          payload.bill_no = billNo
          await db.firms.put(plain({ ...firm, next_bill_no: nextSequenceAfter, updated_at: nowISO(), _dirty: true }))
        }
      } else if (!payload.bill_no?.trim()) {
        throw new Error('Invoice number missing')
      } else {
        const dup = invoices.some((b) => b.bill_no.trim().toUpperCase() === payload.bill_no.trim().toUpperCase())
        if (dup) throw new Error(`Invoice number ${payload.bill_no} already exists`)
      }

      const now = nowISO()
      const named = {
        ...payload,
        party_name: partyLabel.name,
        party_snapshot: payload.party_snapshot
          ? {
              ...payload.party_snapshot,
              name: payload.party_snapshot.name
                ? partyDisplayName(payload.party_snapshot.name, partyLabel.kind)
                : payload.party_snapshot.name,
            }
          : payload.party_snapshot,
      }
      rec = plain({
        ...named,
        id: uid(),
        firm_id: firmId,
        bill_no: payload.bill_no.trim(),
        cancelled_at: null,
        created_at: now,
        updated_at: now,
        is_deleted: false,
        _dirty: true,
      }) as Invoice
      await db.invoices.add(rec)
    })

    try {
      await accounting.load()
      await accounting.postSaleToLedger(rec)
      await repo.update(rec.id, { ledger_pending: false })
    } catch (e) {
      await repo.update(rec.id, { ledger_pending: true })
      const message = e instanceof Error ? e.message : 'Sale voucher post nahi hua'
      throw new Error(`${message}. Bill save ho gaya, lekin ledger pending hai. Dubara save karke voucher banao.`)
    }
    await recordInvoiceMovements(rec)
    await logActivity(firmId, 'create', 'invoice', rec.id, `Invoice ${rec.bill_no} created`)

    await load()
    notifyLocalDirty()
    return rec
    }

    const next = addQueue.then(run, run)
    addQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async function update(id: string, patch: Partial<Invoice>) {
    const existing = await repo.get(id)
    if (!existing) return
    if (isInvoiceCancelled(existing)) {
      throw new Error(`Invoice ${existing.bill_no} cancelled hai — pehle Un-cancel karo.`)
    }
    await assertSalesMonthWritable(existing.firm_id, existing.date, patch.date)
    if (patch.grand_total != null) {
      const nextTotal = money(patch.grand_total)
      const paid = money(existing.amt_paid || 0)
      if (paid > nextTotal + 0.01) {
        const extra = money(paid - nextTotal)
        throw new Error(
          `Bill value ₹${nextTotal.toFixed(2)} hai, receipt ₹${paid.toFixed(2)} lagi hai. Pehle extra ₹${extra.toFixed(2)} ko advance banao ya receipt edit karo. Bill save nahi hui.`,
        )
      }
    }
    if (patch.bill_no && patch.bill_no.trim().toUpperCase() !== existing.bill_no.trim().toUpperCase()) {
      const firmInvoices = await db.invoices.where('firm_id').equals(existing.firm_id).toArray()
      const dup = firmInvoices.some((bill) => (
        bill.id !== id
        && !bill.is_deleted
        && bill.bill_no.trim().toUpperCase() === patch.bill_no!.trim().toUpperCase()
      ))
      if (dup) throw new Error(`Invoice number ${patch.bill_no} already exists`)
    }
    const namedPatch: Partial<Invoice> = { ...patch }
    // Bill edit must not wipe a payment already saved on the bill.
    // Record Payment and Clear Payment write amt_paid themselves.
    delete namedPatch.amt_paid
    delete namedPatch.pay_status
    delete namedPatch.last_payment_date
    if (typeof namedPatch.party_name === 'string') {
      const label = await canonicalPartyLabel(
        existing.firm_id,
        namedPatch.party_id ?? existing.party_id,
        namedPatch.party_name,
      )
      namedPatch.party_name = label.name
      if (namedPatch.party_snapshot) {
        namedPatch.party_snapshot = {
          ...namedPatch.party_snapshot,
          name: namedPatch.party_snapshot.name
            ? partyDisplayName(namedPatch.party_snapshot.name, label.kind)
            : namedPatch.party_snapshot.name,
        }
      }
    }
    const rec = await repo.update(id, namedPatch)
    if (rec) {
      const accounting = useAccountingStore()
      try {
        await accounting.postSaleToLedger(rec)
        await repo.update(id, { ledger_pending: false })
      } catch (e) {
        await repo.update(id, { ledger_pending: true })
        const message = e instanceof Error ? e.message : 'Sale voucher post nahi hua'
        throw new Error(`${message}. Bill update ho gaya, lekin ledger pending hai.`)
      }
      await recordInvoiceMovements(rec)
      await logActivity(rec.firm_id, 'update', 'invoice', rec.id, `Invoice ${rec.bill_no} updated`)
    }
    await load()
  }

  /** Cancel bill: reverse ledger/stock, keep visible with cancelled_at. */
  async function cancel(id: string) {
    const existing = await repo.get(id)
    if (!existing || existing.is_deleted) throw new Error('Invoice not found')
    if (isInvoiceCancelled(existing)) throw new Error(`Invoice ${existing.bill_no} already cancelled`)
    await assertSalesMonthWritable(existing.firm_id, existing.date)

    const now = nowISO()
    const cancelled = plain({
      ...existing,
      cancelled_at: now,
      updated_at: now,
      _dirty: true,
    }) as Invoice
    await db.invoices.put(cancelled)
    await reverseInvoiceEffects(cancelled)
    await logActivity(existing.firm_id, 'cancel', 'invoice', id, `Invoice ${existing.bill_no} cancelled`)
    await load()
    notifyLocalDirty()
    return cancelled
  }

  /**
   * Un-cancel: restore ledger/stock. Caller must enforce typed confirmation in UI.
   */
  async function uncancel(id: string) {
    const existing = await repo.get(id)
    if (!existing || existing.is_deleted) throw new Error('Invoice not found')
    if (!isInvoiceCancelled(existing)) throw new Error(`Invoice ${existing.bill_no} cancelled nahi hai`)
    await assertSalesMonthWritable(existing.firm_id, existing.date)

    const now = nowISO()
    const restored = plain({
      ...existing,
      cancelled_at: null,
      updated_at: now,
      _dirty: true,
    }) as Invoice
    await db.invoices.put(restored)
    await restoreInvoiceEffects(restored)
    await logActivity(existing.firm_id, 'uncancel', 'invoice', id, `Invoice ${existing.bill_no} un-cancelled`)
    await load()
    notifyLocalDirty()
    return restored
  }

  /** Hard delete: hide from history (tombstone). Reverse if still active. */
  async function hardDelete(id: string) {
    const existing = await repo.get(id)
    if (!existing) throw new Error('Invoice not found')
    if (existing.is_deleted) return
    await assertSalesMonthWritable(existing.firm_id, existing.date)

    if (isInvoiceActive(existing)) {
      await reverseInvoiceEffects(existing)
    }

    await repo.remove(id)
    await logActivity(existing.firm_id, 'delete', 'invoice', id, `Invoice ${existing.bill_no} hard-deleted`)
    await load()
  }

  /** @deprecated use hardDelete — kept for older call sites */
  async function remove(id: string) {
    return hardDelete(id)
  }

  async function restore(id: string) {
    const existing = await repo.get(id)
    if (existing) await assertSalesMonthWritable(existing.firm_id, existing.date)
    const rec = await repo.restore(id)
    if (rec) {
      // Restored hard-deleted bills stay Cancelled if they were cancelled before delete.
      if (isInvoiceCancelled(rec)) {
        await logActivity(rec.firm_id, 'restore', 'invoice', id, `Invoice ${rec.bill_no} restored (still cancelled)`)
      } else {
        await restoreInvoiceEffects(rec)
        await logActivity(rec.firm_id, 'restore', 'invoice', id, `Invoice ${rec.bill_no} restored`)
      }
    }
    await load()
  }

  async function recordPayment(
    id: string,
    amount: number,
    isWriteOff: boolean,
    note = '',
    date = '',
    onlyBillIds?: string[],
    opts: RecordInvoicePaymentOpts = {},
  ) {
    const existing = await repo.get(id)
    if (!existing) return
    if (!isInvoiceActive(existing)) {
      throw new Error(`Invoice ${existing.bill_no} cancelled/deleted — payment nahi ho sakta`)
    }

    const paymentAmount = money(Math.max(0, amount))
    if (paymentAmount <= 0) return
    const payDate = date || new Date().toISOString().slice(0, 10)
    const mode = opts.mode ?? (onlyBillIds?.length ? 'primary_then_fifo' : 'fifo')
    const excessAction: PaymentExcessAction = opts.excessAction ?? 'advance'
    const settleReason: PaymentSettleReason = opts.settleReason ?? 'round_off'
    const paymentAccount = opts.paymentAccount || 'Bank Account (Primary)'
    const advanceMode = /cash/i.test(paymentAccount) && !/bank/i.test(paymentAccount) ? 'cash' as const : 'bank' as const
    const utrNote = opts.utr?.trim() ? `UTR ${opts.utr.trim()}` : ''
    const accounting = useAccountingStore()

    if (isWriteOff) {
      const previousPaid = money(existing.amt_paid || 0)
      const outstanding = Math.max(0, money(existing.grand_total - previousPaid))
      const applied = money(Math.min(paymentAmount, outstanding))
      const writeOffAmt = money(Math.max(0, outstanding - applied))
      const reasonText = settleReasonLabel(settleReason)

      await repo.update(id, {
        amt_paid: existing.grand_total,
        pay_status: 'PAID',
        last_payment_date: payDate,
        notes: `${existing.notes || ''} [Write-off: ₹${writeOffAmt.toFixed(2)} — ${reasonText}]`.trim(),
      })

      const settleNote = [note, reasonText && `${reasonText} ₹${writeOffAmt.toFixed(2)}`, utrNote].filter(Boolean).join(' | ')
      if (existing.party_id) {
        await accounting.postSettlementOnAccount({
          mode: 'customer',
          partyId: existing.party_id,
          partyName: existing.party_name,
          date: payDate,
          cash: applied,
          writeOff: writeOffAmt,
          note: settleNote,
          accountName: paymentAccount,
          billIds: [id],
        })
      } else {
        await accounting.postPaymentVoucher(
          id, 'invoice', applied, true, writeOffAmt, payDate, settleNote,
          paymentAccount,
          { replace: false },
        )
      }
      await load()
      return {
        voucherNo: '',
        date: payDate,
        amount: applied,
        partyName: existing.party_name,
        billNo: existing.bill_no,
        account: paymentAccount,
      }
    }

    const firmInvoices = await db.invoices.where('firm_id').equals(existing.firm_id).toArray()
    const allocations = allocateCustomerReceipt(firmInvoices, id, paymentAmount, {
      onlyBillIds,
      mode,
    })
    if (allocations.length === 0) {
      throw new Error('Is party par koi open invoice nahi mila.')
    }

    const billNos: Record<string, string> = {}
    for (const allocation of allocations) {
      const inv = firmInvoices.find((row) => row.id === allocation.id)
      if (inv) billNos[inv.id] = inv.bill_no
    }

    const appliedTotal = allocationAppliedTotal(allocations)
    const excess = money(paymentAmount - appliedTotal)
    if (excess > 0.01 && excessAction === 'block') {
      throw new Error(
        `₹${excess.toFixed(2)} bills se zyada hai. Amount kam karein, ya excess ko Advance / Ignore choose karein.`,
      )
    }

    const breakdown = formatAllocBreakdown(allocations, billNos)
    const allocTag = buildAllocTag(allocations, billNos)
    let voucherCash = paymentAmount
    let excessNote = ''
    if (excess > 0.01 && excessAction === 'advance') {
      voucherCash = appliedTotal
      excessNote = `Excess ₹${excess.toFixed(2)} → customer advance`
    } else if (excess > 0.01 && excessAction === 'ignore') {
      voucherCash = appliedTotal
      excessNote = `Excess ₹${excess.toFixed(2)} ignored (not recorded)`
    }

    const lumpPrefix = allocations.length > 1 || excess > 0.01
      ? `Lump ₹${paymentAmount.toLocaleString('en-IN')} · ${breakdown}`
      : breakdown
    const finalNote = [note, utrNote, lumpPrefix, excessNote, allocTag].filter(Boolean).join(' | ')
    const billIds = allocations.map((row) => row.id)
    let voucherNo = ''
    if (existing.party_id) {
      const saved = await accounting.postSettlementOnAccount({
        mode: 'customer',
        partyId: existing.party_id,
        partyName: existing.party_name,
        date: payDate,
        cash: voucherCash,
        note: finalNote,
        accountName: paymentAccount,
        billIds,
      })
      voucherNo = saved?.voucher_no || ''
    } else {
      const saved = await accounting.postPaymentVoucher(
        id, 'invoice', voucherCash, false, 0, payDate, finalNote,
        paymentAccount,
        { replace: false },
      )
      voucherNo = saved?.voucher_no || ''
    }

    for (const allocation of allocations) {
      const inv = firmInvoices.find((row) => row.id === allocation.id)
      if (!inv) continue
      const newAmtPaid = money((inv.amt_paid || 0) + allocation.amount)
      await repo.update(inv.id, {
        amt_paid: newAmtPaid,
        pay_status: payStatusFromPaid(inv.grand_total, newAmtPaid),
        last_payment_date: payDate,
      })
    }

    if (excess > 0.01 && excessAction === 'advance') {
      const advanceStore = usePartyAdvanceStore()
      await advanceStore.record({
        party_id: existing.party_id,
        party_name: existing.party_name,
        direction: 'in',
        date: payDate,
        amount: excess,
        mode: advanceMode,
        narration: `Excess from receipt on ${existing.bill_no}${note ? ` — ${note}` : ''}`,
      })
    }

    await load()
    return {
      voucherNo,
      date: payDate,
      amount: voucherCash,
      partyName: existing.party_name,
      billNo: existing.bill_no,
      account: paymentAccount,
    }
  }

  async function clearPayment(id: string, voucherId?: string) {
    const existing = await repo.get(id)
    if (!existing) {
      throw new Error('Invoice nahi mili — payment clear fail')
    }
    if (!isInvoiceActive(existing)) {
      throw new Error(`Invoice ${existing.bill_no} cancelled/deleted — payment clear nahi ho sakta`)
    }

    const firmInvoices = await db.invoices.where('firm_id').equals(existing.firm_id).toArray()
    const firmVouchers = await db.vouchers
      .where('firm_id')
      .equals(existing.firm_id)
      .filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
      .toArray()
    const plan = planInvoicePaymentClear(existing, firmInvoices, firmVouchers)
    const action = resolvePaymentClearAction(existing.amt_paid || 0, plan.hasCoveringVoucher)

    if (action === 'none') {
      throw new Error(`Invoice ${existing.bill_no} par koi payment nahi hai.`)
    }

    const covering = firmVouchers
      .filter((v) => plan.voucherIds.includes(v.id))
      .sort((a, b) => b.date.localeCompare(a.date) || (b.updated_at || '').localeCompare(a.updated_at || ''))
    const target = voucherId ? covering.find((v) => v.id === voucherId) : covering[0]
    const accounting = useAccountingStore()
    const stamp = new Date().toISOString().slice(0, 10)

    if (voucherId && !target) {
      throw new Error('Voucher nahi mili — payment clear fail')
    }

    if (!target) {
      await repo.update(id, {
        amt_paid: 0,
        pay_status: payStatusFromPaid(existing.grand_total, 0),
        last_payment_date: undefined,
        notes: `${existing.notes || ''} [Payment reversed ${stamp}]`.trim(),
      })
      await logActivity(existing.firm_id, 'update', 'invoice', id, `Bill payment cleared without voucher on ${existing.bill_no}`)
      await load()
      return
    }

    await accounting.deleteVoucherById(target.id)

    const parts = parseAllocTag(target.narration || '')
    const reductions = parts.length
      ? parts
      : [{
          id: existing.id,
          amount: money((target.entries || []).reduce((sum, entry) => {
            const bank = /bank|cash/i.test(entry.accountName || '') ? (entry.debit || 0) : 0
            const writeOff = /round\s*off/i.test(entry.accountName || '') ? (entry.debit || 0) : 0
            return sum + bank + writeOff
          }, 0)),
        }]

    for (const part of reductions) {
      const inv = firmInvoices.find((row) => row.id === part.id)
      if (!inv) continue
      const nextPaid = money(Math.max(0, (inv.amt_paid || 0) - part.amount))
      await repo.update(inv.id, {
        amt_paid: nextPaid,
        pay_status: payStatusFromPaid(inv.grand_total, nextPaid),
        last_payment_date: nextPaid <= 0.01 ? undefined : inv.last_payment_date,
        notes: `${inv.notes || ''} [Receipt reversed ${stamp} ₹${part.amount.toFixed(2)}]`.trim(),
      })
    }

    await logActivity(
      existing.firm_id,
      'update',
      'invoice',
      id,
      `One receipt reversed on ${existing.bill_no}${reductions.length > 1 ? ` (${reductions.length} bills)` : ''}`,
    )
    await load()
  }

  /** Match the bill's paid figure to the receipt already saved. apply=false only previews. Never deletes a receipt. */
  async function alignPaidToReceipt(id: string, apply = false) {
    const existing = await repo.get(id)
    if (!existing) throw new Error('Invoice nahi mili')
    if (!isInvoiceActive(existing)) {
      throw new Error(`Invoice ${existing.bill_no} cancelled/deleted — paid nahi badlega`)
    }
    const vouchers = await db.vouchers
      .where('firm_id')
      .equals(existing.firm_id)
      .filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
      .toArray()
    if (!findCoveringPayVouchers(existing.id, vouchers).length) {
      throw new Error(`${existing.bill_no} par receipt nahi mili. Paid nahi badla.`)
    }
    const receiptPaid = allocatedReceiptOnBill(existing.id, vouchers)
    const nextPaid = money(Math.min(money(existing.grand_total), receiptPaid))
    const previous = money(existing.amt_paid || 0)
    const changed = Math.abs(nextPaid - previous) > 0.01
    if (apply && changed) {
      await repo.update(id, {
        amt_paid: nextPaid,
        pay_status: payStatusFromPaid(existing.grand_total, nextPaid),
      })
      await logActivity(
        existing.firm_id,
        'update',
        'invoice',
        id,
        `Paid on ${existing.bill_no} set to receipt ₹${nextPaid.toFixed(2)} (was ₹${previous.toFixed(2)}). Receipt not deleted.`,
      )
      await load()
    }
    return { changed, previous, next: nextPaid, billNo: existing.bill_no }
  }

  /** Dispute flag. Does not change the bill amount or any receipt. Locked months included. */
  async function setPaymentHold(id: string, hold: boolean) {
    const existing = await repo.get(id)
    if (!existing) throw new Error('Invoice nahi mili')
    if (!isInvoiceActive(existing)) throw new Error(`Invoice ${existing.bill_no} cancelled/deleted`)
    await repo.update(id, { payment_hold: hold })
    await logActivity(
      existing.firm_id,
      'update',
      'invoice',
      id,
      hold ? `${existing.bill_no} hold — FIFO is bill ko chhodega` : `${existing.bill_no} hold hata`,
    )
    await load()
  }

  return {
    list,
    loaded,
    load,
    add,
    update,
    cancel,
    uncancel,
    hardDelete,
    remove,
    restore,
    recordPayment,
    clearPayment,
    alignPaidToReceipt,
    setPaymentHold,
  }
})
