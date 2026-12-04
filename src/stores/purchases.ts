import { defineStore } from 'pinia'
import { ref } from 'vue'
import { db } from '@/data/db'
import { createRepo } from '@/data/repo'
import { useFirmStore } from './firm'
import { useAccountingStore } from './accounting'
import { logActivity } from '@/services/activityLog'
import { recordPurchaseMovements } from '@/services/inventoryLedger'
import { billUpdatesStock } from '@/services/billStock'
import {
  allocateVendorPayment,
  allocationAppliedTotal,
  buildAllocTag,
  formatAllocBreakdown,
  parseAllocTag,
  payStatusFromPaidPurchase,
  settleReasonLabel,
  withMsPrefix,
  type PaymentAllocMode,
  type PaymentExcessAction,
  type PaymentSettleReason,
} from '@/services/partyPaymentAllocation'
import { usePartyAdvanceStore } from '@/stores/partyAdvances'
import { findCoveringPayVouchers, planPurchasePaymentClear } from '@/services/paymentReversal'
import { resolvePaymentClearAction } from '@/services/paymentClear'
import { isSalesMonthLocked, salesMonthLockMessage, salesPeriodFromDate } from '@/services/salesMonthLock'
import { movePurchaseBillsToFirm, type MovePurchaseBillsResult } from '@/services/purchaseCorrection'
import {
  assertPurchaseReelsHaveNoConsumptionHistory,
  createConsumablesFromPurchase,
  createReelsFromPurchase,
  purchaseHasConsumableLines,
  purchaseHasReelLines,
  purchaseReelStockChanged,
  reversePurchaseConsumables,
  reversePurchaseReels,
  type PurchaseConsumableSpec,
  type PurchaseReelSpec,
} from '@/services/production'
import {
  createCapitalAssetsFromPurchase,
  reversePurchaseCapitalAssets,
} from '@/services/assets'
import {
  restoreAttachmentsForEntity,
  softDeleteAttachmentsForEntity,
} from '@/services/documentAttachments'
import type { Purchase } from '@/types/models'

export interface RecordPurchasePaymentOpts {
  mode?: PaymentAllocMode
  excessAction?: PaymentExcessAction
  settleReason?: PaymentSettleReason
}

const repo = createRepo<Purchase>(db.purchases)
const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100

async function assertBooksMonthWritable(firmId: string, ...dates: Array<string | undefined | null>) {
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

async function syncPaymentVoucher(purchase: Purchase) {
  const accounting = useAccountingStore()
  const paid = money(Math.max(purchase.amt_paid || 0, 0))
  if (paid <= 0) {
    await accounting.reverseLedgerByRef(`${purchase.id}_PAY`)
    return
  }
  await accounting.postPaymentVoucher(
    purchase.id,
    'purchase',
    paid,
    false,
    0,
    purchase.last_payment_date || purchase.received_date || purchase.date,
    'Recorded on purchase save',
  )
}

export const usePurchaseStore = defineStore('purchases', () => {
  const list = ref<Purchase[]>([])
  const loaded = ref(false)

  async function load() {
    const firm = useFirmStore()
    list.value = await repo.all(firm.activeFirmId)
    loaded.value = true
  }

  async function add(data: Omit<Purchase, 'id' | 'firm_id' | 'created_at' | 'updated_at' | 'is_deleted' | '_dirty'>): Promise<Purchase> {
    const firmStore = useFirmStore()
    const firmId = firmStore.activeFirmId
    const accounting = useAccountingStore()

    const rec = await repo.create({
      ...data,
      supplier_name: withMsPrefix(data.supplier_name),
      firm_id: firmId,
    } as any)

    // Post to double-entry ledger
    await accounting.postPurchaseToLedger(rec)
    await syncPaymentVoucher(rec)
    await recordPurchaseMovements(rec)
    // Reel / consumable stock confirmed separately in UI.
    await createCapitalAssetsFromPurchase(rec)
    await logActivity(firmId, 'create', 'purchase', rec.id, `Purchase ${rec.bill_no} from ${rec.supplier_name}`)

    await load()
    return rec
  }

  async function update(id: string, patch: Partial<Purchase>) {
    const namedPatch: Partial<Purchase> = typeof patch.supplier_name === 'string'
      ? { ...patch, supplier_name: withMsPrefix(patch.supplier_name) }
      : patch
    const existing = await repo.get(id)
    const next = existing ? ({ ...existing, ...namedPatch } as Purchase) : undefined
    const reelStockChanged = !!existing && !!next && purchaseReelStockChanged(existing, next)
    if (reelStockChanged) {
      await assertPurchaseReelsHaveNoConsumptionHistory(id, 'update')
    }

    const rec = await repo.update(id, namedPatch)
    if (rec && existing) {
      const accounting = useAccountingStore()
      if (billUpdatesStock(existing) && !billUpdatesStock(rec)) {
        await assertPurchaseReelsHaveNoConsumptionHistory(id, 'update')
        await reversePurchaseReels(id)
        await reversePurchaseConsumables(id)
      }
      await accounting.postPurchaseToLedger(rec)
      const paidBefore = money(existing.amt_paid || 0)
      const paidAfter = money(rec.amt_paid || 0)
      const paidTouched = patch.amt_paid != null && Math.abs(paidBefore - paidAfter) > 0.01
      const covering = await hasCoveringPayVoucher(existing.id, existing.firm_id)
      if (covering && paidTouched) {
        await repo.update(id, {
          amt_paid: existing.amt_paid,
          pay_status: existing.pay_status,
          last_payment_date: existing.last_payment_date,
        })
      } else if (!covering && paidTouched) {
        const refreshed = await repo.get(id)
        if (refreshed) await syncPaymentVoucher(refreshed)
      }
      await recordPurchaseMovements(rec)
      await createCapitalAssetsFromPurchase(rec)
      await logActivity(rec.firm_id, 'update', 'purchase', rec.id, `Purchase ${rec.bill_no} updated`)
    } else if (rec) {
      const accounting = useAccountingStore()
      await accounting.postPurchaseToLedger(rec)
      await recordPurchaseMovements(rec)
      await createCapitalAssetsFromPurchase(rec)
      await logActivity(rec.firm_id, 'update', 'purchase', rec.id, `Purchase ${rec.bill_no} updated`)
    }
    await load()
    return {
      reelStockChanged,
      needsReelConfirm: !!rec && billUpdatesStock(rec) && purchaseHasReelLines(rec),
      needsConsumableConfirm: !!rec && billUpdatesStock(rec) && purchaseHasConsumableLines(rec),
    }
  }

  async function confirmReelStock(purchaseId: string, specs: PurchaseReelSpec[], opts?: { replaceExisting?: boolean }) {
    const rec = await repo.get(purchaseId)
    if (!rec || rec.is_deleted) throw new Error('Purchase not found')
    if (!billUpdatesStock(rec)) throw new Error('Is bill par stock update band hai — pehle "Update stock" enable karo')
    if (!purchaseHasReelLines(rec) && !(specs || []).length) {
      throw new Error('Is purchase me paper reel lines nahi hain')
    }
    if (opts?.replaceExisting) {
      await assertPurchaseReelsHaveNoConsumptionHistory(purchaseId, 'update')
      await reversePurchaseReels(purchaseId)
    }
    const count = await createReelsFromPurchase(rec, specs)
    await logActivity(rec.firm_id, 'create', 'reel_stock', rec.id, `Confirmed ${count} reels from purchase ${rec.bill_no}`)
    await load()
    return { count }
  }

  async function confirmConsumableStock(purchaseId: string, specs: PurchaseConsumableSpec[], opts?: { replaceExisting?: boolean }) {
    const rec = await repo.get(purchaseId)
    if (!rec || rec.is_deleted) throw new Error('Purchase not found')
    if (!billUpdatesStock(rec)) throw new Error('Is bill par stock update band hai — pehle "Update stock" enable karo')
    if (!purchaseHasConsumableLines(rec) && !(specs || []).length) {
      throw new Error('Is purchase me consumable lines nahi hain')
    }
    if (opts?.replaceExisting) {
      await reversePurchaseConsumables(purchaseId)
    }
    const count = await createConsumablesFromPurchase(rec, specs)
    await logActivity(rec.firm_id, 'create', 'stock_movement', rec.id, `Confirmed ${count} consumables from purchase ${rec.bill_no}`)
    await load()
    try {
      const { useProductionStore } = await import('./production')
      await useProductionStore().load()
    } catch {
      /* production store optional */
    }
    return { count }
  }

  async function remove(id: string) {
    const existing = await repo.get(id)
    if (existing) {
      await assertPurchaseReelsHaveNoConsumptionHistory(id, 'delete')
    }
    await softDeleteAttachmentsForEntity('purchase', id, existing?.firm_id)
    await repo.remove(id)
    await reversePurchaseReels(id)
    await reversePurchaseConsumables(id)
    await reversePurchaseCapitalAssets(id)
    const accounting = useAccountingStore()
    await accounting.reverseLedgerByRef(id)
    await accounting.reverseLedgerByRef(`${id}_PAY`)
    if (existing) {
      await recordPurchaseMovements({ ...existing, is_deleted: true })
      await logActivity(existing.firm_id, 'delete', 'purchase', id, `Purchase ${existing.bill_no} deleted`)
    }
    await load()
  }

  async function recordPayment(
    id: string,
    amount: number,
    isWriteOff: boolean,
    note = '',
    date = '',
    paymentAccountName?: string,
    onlyBillIds?: string[],
    opts: RecordPurchasePaymentOpts = {},
  ) {
    const existing = await repo.get(id)
    if (!existing) return

    const paymentAmount = money(Math.max(0, amount))
    if (paymentAmount <= 0) return
    const payDate = date || new Date().toISOString().slice(0, 10)
    await assertBooksMonthWritable(existing.firm_id, payDate)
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
        id, 'purchase', applied, true, writeOffAmt, payDate, settleNote, paymentAccountName,
        { replace: false },
      )
      await load()
      return
    }

    const firmPurchases = await db.purchases.where('firm_id').equals(existing.firm_id).toArray()
    const allocations = allocateVendorPayment(firmPurchases, id, paymentAmount, {
      onlyBillIds,
      mode,
    })
    if (allocations.length === 0) {
      throw new Error('Is supplier par koi open purchase nahi mila.')
    }

    const billNos: Record<string, string> = {}
    for (const allocation of allocations) {
      const pur = firmPurchases.find((row) => row.id === allocation.id)
      if (pur) billNos[pur.id] = pur.bill_no || pur.id.slice(0, 8)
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
      excessNote = `Excess ₹${excess.toFixed(2)} → vendor advance`
    } else if (excess > 0.01 && excessAction === 'ignore') {
      voucherCash = appliedTotal
      excessNote = `Excess ₹${excess.toFixed(2)} ignored (not recorded)`
    }

    const lumpPrefix = allocations.length > 1 || excess > 0.01
      ? `Lump ₹${paymentAmount.toLocaleString('en-IN')} · ${breakdown}`
      : breakdown
    const finalNote = [note, lumpPrefix, excessNote, allocTag].filter(Boolean).join(' | ')
    await accounting.postPaymentVoucher(
      id, 'purchase', voucherCash, false, 0, payDate, finalNote, paymentAccountName,
      { replace: false },
    )

    for (const allocation of allocations) {
      const pur = firmPurchases.find((row) => row.id === allocation.id)
      if (!pur) continue
      const newAmtPaid = money((pur.amt_paid || 0) + allocation.amount)
      await repo.update(pur.id, {
        amt_paid: newAmtPaid,
        pay_status: payStatusFromPaidPurchase(pur.grand_total, newAmtPaid),
        last_payment_date: payDate,
      })
    }

    if (excess > 0.01 && excessAction === 'advance') {
      const advanceStore = usePartyAdvanceStore()
      await advanceStore.record({
        party_id: existing.supplier_id,
        party_name: existing.supplier_name,
        direction: 'out',
        date: payDate,
        amount: excess,
        mode: /cash/i.test(paymentAccountName || '') && !/bank/i.test(paymentAccountName || '') ? 'cash' : 'bank',
        narration: `Excess from payment on ${existing.bill_no}${note ? ` — ${note}` : ''}`,
      })
    }

    await load()
  }

  async function clearPayment(id: string, voucherId?: string) {
    const existing = await repo.get(id)
    if (!existing || existing.is_deleted) {
      throw new Error('Purchase nahi mili — payment clear fail')
    }

    const firmPurchases = await db.purchases.where('firm_id').equals(existing.firm_id).toArray()
    const firmVouchers = await db.vouchers
      .where('firm_id')
      .equals(existing.firm_id)
      .filter((v) => !v.is_deleted && (v.type === 'RECEIPT' || v.type === 'PAYMENT'))
      .toArray()
    const plan = planPurchasePaymentClear(existing, firmPurchases, firmVouchers)
    const action = resolvePaymentClearAction(existing.amt_paid || 0, plan.hasCoveringVoucher)

    if (action === 'none') {
      throw new Error(`Purchase ${existing.bill_no} par koi payment nahi hai.`)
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
        pay_status: payStatusFromPaidPurchase(existing.grand_total, 0),
        last_payment_date: undefined,
        notes: `${existing.notes || ''} [Payment reversed ${stamp}]`.trim(),
      })
      await logActivity(existing.firm_id, 'update', 'purchase', id, `Bill payment cleared without voucher on ${existing.bill_no}`)
      await load()
      return
    }

    await assertBooksMonthWritable(existing.firm_id, target.date)
    await accounting.deleteVoucherById(target.id)

    const parts = parseAllocTag(target.narration || '')
    const reductions = parts.length
      ? parts
      : [{
          id: existing.id,
          amount: money((target.entries || []).reduce((sum, entry) => {
            const bank = /bank|cash/i.test(entry.accountName || '') ? (entry.credit || 0) : 0
            const writeOff = /round\s*off/i.test(entry.accountName || '') ? (entry.credit || 0) : 0
            return sum + bank + writeOff
          }, 0)),
        }]

    for (const part of reductions) {
      const pur = firmPurchases.find((row) => row.id === part.id)
      if (!pur) continue
      const nextPaid = money(Math.max(0, (pur.amt_paid || 0) - part.amount))
      await repo.update(pur.id, {
        amt_paid: nextPaid,
        pay_status: payStatusFromPaidPurchase(pur.grand_total, nextPaid),
        last_payment_date: nextPaid <= 0.01 ? undefined : pur.last_payment_date,
        notes: `${pur.notes || ''} [Payment reversed ${stamp} ₹${part.amount.toFixed(2)}]`.trim(),
      })
    }

    await logActivity(
      existing.firm_id,
      'update',
      'purchase',
      id,
      `One payment reversed on ${existing.bill_no}${reductions.length > 1 ? ` (${reductions.length} bills)` : ''}`,
    )
    await load()
  }

  async function restore(id: string) {
    const rec = await repo.restore(id)
    if (rec) {
      await restoreAttachmentsForEntity('purchase', id, rec.firm_id)
      const accounting = useAccountingStore()
      await accounting.postPurchaseToLedger(rec)
      await syncPaymentVoucher(rec)
      await recordPurchaseMovements(rec)
      await createCapitalAssetsFromPurchase(rec)
      await logActivity(rec.firm_id, 'restore', 'purchase', id, `Purchase ${rec.bill_no} restored`)
    }
    await load()
  }

  async function moveToFirm(purchaseIds: string[], toFirmId: string, note = ''): Promise<MovePurchaseBillsResult> {
    const firm = useFirmStore()
    const result = await movePurchaseBillsToFirm({
      purchaseIds,
      fromFirmId: firm.activeFirmId,
      toFirmId,
      note,
    })
    await load()
    return result
  }

  return {
    list,
    loaded,
    load,
    add,
    update,
    remove,
    restore,
    recordPayment,
    clearPayment,
    moveToFirm,
    confirmReelStock,
    confirmConsumableStock,
  }
})
