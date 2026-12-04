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
  payStatusFromPaid,
  settleReasonLabel,
  withMsPrefix,
  type PaymentAllocMode,
  type PaymentExcessAction,
  type PaymentSettleReason,
} from '@/services/partyPaymentAllocation'
import { findCoveringPayVouchers, planInvoicePaymentClear } from '@/services/paymentReversal'
import { resolvePaymentClearAction } from '@/services/paymentClear'
import { isSalesMonthLocked, salesMonthLockMessage, salesPeriodFromDate } from '@/services/salesMonthLock'
import { usePartyAdvanceStore } from '@/stores/partyAdvances'
import type { Invoice } from '@/types/models'

export interface RecordInvoicePaymentOpts {
  mode?: PaymentAllocMode
  excessAction?: PaymentExcessAction
  settleReason?: PaymentSettleReason
}

const repo = createRepo<Invoice>(db.invoices)
const plain = <X>(o: X): X => JSON.parse(JSON.stringify(o))
let addQueue = Promise.resolve()
const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100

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
  if (paid <= 0) {
    await accounting.reverseLedgerByRef(`${invoice.id}_PAY`)
    return
  }
  await accounting.postPaymentVoucher(
    invoice.id,
    'invoice',
    paid,
    false,
    0,
    invoice.last_payment_date || invoice.date,
    'Recorded on invoice save',
  )
}

async function reverseInvoiceEffects(invoice: Invoice) {
  const accounting = useAccountingStore()
  await accounting.reverseLedgerByRef(invoice.id)
  await accounting.reverseLedgerByRef(`${invoice.id}_PAY`)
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
        party_name: withMsPrefix(payload.party_name),
        party_snapshot: payload.party_snapshot?.name
          ? { ...payload.party_snapshot, name: withMsPrefix(payload.party_snapshot.name) }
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
      await syncReceiptVoucher(rec)
    } catch (e) {
      console.warn('Ledger posting skipped:', e)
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
    const namedPatch: Partial<Invoice> = { ...patch }
    if (typeof namedPatch.party_name === 'string') namedPatch.party_name = withMsPrefix(namedPatch.party_name)
    if (namedPatch.party_snapshot?.name) {
      namedPatch.party_snapshot = {
        ...namedPatch.party_snapshot,
        name: withMsPrefix(namedPatch.party_snapshot.name),
      }
    }
    const rec = await repo.update(id, namedPatch)
    if (rec) {
      const accounting = useAccountingStore()
      await accounting.postSaleToLedger(rec)
      const paidBefore = money(existing.amt_paid || 0)
      const paidAfter = money(rec.amt_paid || 0)
      const paidTouched = patch.amt_paid != null && Math.abs(paidBefore - paidAfter) > 0.01
      const covering = await hasCoveringPayVoucher(existing.id, existing.firm_id)
      // A recorded receipt/allocation voucher is the source of truth.
      // Editing the bill must not wipe it. Payment amount changes go through Record / Clear Payment.
      if (covering && paidTouched) {
        await repo.update(id, {
          amt_paid: existing.amt_paid,
          pay_status: existing.pay_status,
          last_payment_date: existing.last_payment_date,
        })
      } else if (!covering && paidTouched) {
        const refreshed = await repo.get(id)
        if (refreshed) await syncReceiptVoucher(refreshed)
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

      const accounting = useAccountingStore()
      const settleNote = `${note}${note ? ' | ' : ''}${reasonText} ₹${writeOffAmt.toFixed(2)}`
      await accounting.postPaymentVoucher(
        id, 'invoice', applied, true, writeOffAmt, payDate, settleNote,
        'Bank Account (Primary)',
        { replace: false },
      )
      await load()
      return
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

    const accounting = useAccountingStore()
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
    const finalNote = [note, lumpPrefix, excessNote, allocTag].filter(Boolean).join(' | ')
    await accounting.postPaymentVoucher(
      id, 'invoice', voucherCash, false, 0, payDate, finalNote,
      'Bank Account (Primary)',
      { replace: false },
    )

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
        mode: 'bank',
        narration: `Excess from receipt on ${existing.bill_no}${note ? ` — ${note}` : ''}`,
      })
    }

    await load()
  }

  async function clearPayment(id: string) {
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

    const accounting = useAccountingStore()
    for (const refId of plan.voucherRefIds) {
      await accounting.reverseLedgerByRef(refId)
    }
    // Fallback: delete by id if ref reverse missed (empty/mismatched ref_id).
    for (const voucherId of plan.voucherIds) {
      const still = await db.vouchers.get(voucherId)
      if (still && !still.is_deleted) await accounting.deleteVoucherById(voucherId)
    }

    if (action === 'voucher_only') {
      await logActivity(existing.firm_id, 'update', 'invoice', id, `Orphan payment voucher removed for ${existing.bill_no}`)
      await load()
      return
    }

    const stamp = new Date().toISOString().slice(0, 10)
    const targetIds = plan.billIds

    for (const billId of targetIds) {
      const inv = firmInvoices.find((row) => row.id === billId)
      if (!inv || money(inv.amt_paid || 0) <= 0) continue
      await repo.update(billId, {
        amt_paid: 0,
        pay_status: payStatusFromPaid(inv.grand_total, 0),
        last_payment_date: undefined,
        notes: `${inv.notes || ''} [Payment reversed ${stamp}]`.trim(),
      })
    }

    await logActivity(
      existing.firm_id,
      'update',
      'invoice',
      id,
      `Payment reversed on ${existing.bill_no}${targetIds.length > 1 ? ` (+${targetIds.length - 1} linked bills)` : ''}`,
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
  }
})
