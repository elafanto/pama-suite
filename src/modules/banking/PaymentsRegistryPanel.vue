<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useAccountingStore } from '@/stores/accounting'
import { useInvoiceStore } from '@/stores/invoices'
import { usePurchaseStore } from '@/stores/purchases'
import { useFirmStore } from '@/stores/firm'
import {
  buildPaymentRegistry,
  paymentRegistryTotals,
  type PaymentRegistryRow,
} from '@/services/paymentRegistry'

const accountingStore = useAccountingStore()
const invoiceStore = useInvoiceStore()
const purchaseStore = usePurchaseStore()
const firmStore = useFirmStore()

const busy = ref(false)
const filter = ref<'all' | 'duplicates' | 'in' | 'out'>('all')
const search = ref('')
const selected = ref<Set<string>>(new Set())

onMounted(async () => {
  busy.value = true
  try {
    await Promise.all([
      accountingStore.load(),
      invoiceStore.load(),
      purchaseStore.load(),
    ])
  } finally {
    busy.value = false
  }
})

const allRows = computed(() => buildPaymentRegistry({
  vouchers: accountingStore.vouchers,
  invoices: invoiceStore.list.filter((i) => i.firm_id === firmStore.activeFirmId),
  purchases: purchaseStore.list.filter((p) => p.firm_id === firmStore.activeFirmId),
}))

const totals = computed(() => paymentRegistryTotals(allRows.value))

const visibleRows = computed(() => {
  const q = search.value.trim().toLowerCase()
  return allRows.value.filter((row) => {
    if (filter.value === 'duplicates' && !row.duplicateGroupId) return false
    if (filter.value === 'in' && row.direction !== 'in') return false
    if (filter.value === 'out' && row.direction !== 'out') return false
    if (!q) return true
    const hay = `${row.partyName} ${row.billNo} ${row.narration} ${row.voucherNo}`.toLowerCase()
    return hay.includes(q)
  })
})

function n2(n: number) {
  return (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function toggleSelect(id: string) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

function selectDuplicateExtras() {
  const seenBillVoucher = new Map<string, string>()
  const next = new Set<string>()
  for (const row of [...allRows.value].sort((a, b) => a.date.localeCompare(b.date))) {
    if (row.billId && row.billKind && row.voucherId) {
      const key = `${row.billKind}:${row.billId}`
      if (seenBillVoucher.has(key)) next.add(row.id)
      else seenBillVoucher.set(key, row.id)
    }
    if (row.duplicateGroupId) {
      const inGroup = allRows.value.filter((r) => r.duplicateGroupId === row.duplicateGroupId)
      if (inGroup.length > 1) {
        const sorted = [...inGroup].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
        sorted.slice(1).forEach((r) => next.add(r.id))
      }
    }
  }
  selected.value = next
}

function clearSelection() {
  selected.value = new Set()
}

async function removePaymentEntry(row: PaymentRegistryRow) {
  const swallowOrphan = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    if (!row.voucherId || !/not found|no payment|was not found/i.test(msg)) throw err
  }
  if (row.billId && row.billKind === 'invoice') {
    try {
      await invoiceStore.clearPayment(row.billId, row.voucherId || undefined)
      return
    } catch (err) {
      swallowOrphan(err)
    }
  } else if (row.billId && row.billKind === 'purchase') {
    try {
      await purchaseStore.clearPayment(row.billId, row.voucherId || undefined)
      return
    } catch (err) {
      swallowOrphan(err)
    }
  }

  if (row.voucherId) {
    await accountingStore.deleteVoucherById(row.voucherId)
  } else {
    throw new Error('Could not remove the payment. Bill or voucher was not found.')
  }
}

async function removeRow(row: PaymentRegistryRow) {
  const label = `${row.direction === 'in' ? 'Receipt' : 'Payment'} ₹${n2(row.amount)} · ${row.partyName || row.billNo}`
  if (!confirm(`Remove this entry?\n\n${label}\n\nThe bill’s paid amount and the voucher, if any, will be reversed.`)) return

  busy.value = true
  try {
    await removePaymentEntry(row)
    selected.value.delete(row.id)
    await accountingStore.load()
    await invoiceStore.load()
    await purchaseStore.load()
  } catch (err: any) {
    alert(err?.message || 'Remove fail')
  } finally {
    busy.value = false
  }
}

async function removeSelected() {
  const rows = allRows.value.filter((r) => selected.value.has(r.id))
  if (!rows.length) return alert('No row selected.')
  if (!confirm(`Remove ${rows.length} payment(s)?`)) return

  busy.value = true
  let ok = 0
  try {
    for (const row of rows) {
      try {
        await removePaymentEntry(row)
        ok++
      } catch {
        // continue with rest
      }
    }
    selected.value = new Set()
    await Promise.all([accountingStore.load(), invoiceStore.load(), purchaseStore.load()])
    alert(`${ok} / ${rows.length} removed`)
  } finally {
    busy.value = false
  }
}

async function refresh() {
  busy.value = true
  try {
    await Promise.all([accountingStore.load(), invoiceStore.load(), purchaseStore.load()])
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <div class="pp-card p-4 flex flex-wrap items-center gap-3">
      <div>
        <h2 class="font-semibold text-navy">All Payments</h2>
        <p class="text-xs text-slate-500">Receipts and vendor payments in one place. Duplicates are highlighted. Use ↩️ to remove an incorrect entry.</p>
      </div>
      <button type="button" class="pp-btn pp-btn-ghost !py-1.5 text-xs ml-auto" :disabled="busy" @click="refresh">
        Refresh
      </button>
    </div>

    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <div class="pp-card p-3">
        <div class="text-xs text-slate-500">Entries</div>
        <div class="text-lg font-bold text-navy">{{ totals.count }}</div>
      </div>
      <div class="pp-card p-3">
        <div class="text-xs text-slate-500">Received</div>
        <div class="text-lg font-bold text-emerald-700 tabular-nums">₹{{ n2(totals.receipts) }}</div>
      </div>
      <div class="pp-card p-3">
        <div class="text-xs text-slate-500">Paid</div>
        <div class="text-lg font-bold text-orange-700 tabular-nums">₹{{ n2(totals.payments) }}</div>
      </div>
      <div class="pp-card p-3">
        <div class="text-xs text-slate-500">Duplicate</div>
        <div class="text-lg font-bold text-rose-700">{{ totals.duplicateRows }}</div>
      </div>
    </div>

    <div class="pp-card p-3 space-y-2">
      <input v-model="search" type="search" class="pp-input w-full text-sm" placeholder="Party, bill, narration" />
      <div class="flex gap-2 overflow-x-auto">
        <button type="button" class="pp-btn shrink-0 !py-1 text-xs" :class="filter === 'all' ? 'pp-btn-primary' : 'pp-btn-ghost'" @click="filter = 'all'">All</button>
        <button type="button" class="pp-btn shrink-0 !py-1 text-xs" :class="filter === 'duplicates' ? 'pp-btn-primary' : 'pp-btn-ghost'" @click="filter = 'duplicates'">Duplicate</button>
        <button type="button" class="pp-btn shrink-0 !py-1 text-xs" :class="filter === 'in' ? 'pp-btn-primary' : 'pp-btn-ghost'" @click="filter = 'in'">Received</button>
        <button type="button" class="pp-btn shrink-0 !py-1 text-xs" :class="filter === 'out' ? 'pp-btn-primary' : 'pp-btn-ghost'" @click="filter = 'out'">Paid</button>
      </div>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="pp-btn pp-btn-ghost text-xs" @click="selectDuplicateExtras">Select duplicates</button>
        <button type="button" class="pp-btn pp-btn-ghost text-xs" @click="clearSelection">Clear</button>
        <button
          type="button"
          class="pp-btn pp-btn-danger text-xs"
          :disabled="busy || !selected.size"
          @click="removeSelected"
        >
          Remove {{ selected.size }}
        </button>
      </div>
    </div>

    <div class="lg:hidden space-y-2">
      <article
        v-for="row in visibleRows"
        :key="row.id"
        class="pp-card p-3"
        :class="row.duplicateGroupId ? 'border-rose-200 bg-rose-50/70' : ''"
      >
        <div class="flex items-start gap-2">
          <input class="mt-1" type="checkbox" :checked="selected.has(row.id)" @change="toggleSelect(row.id)" />
          <div class="min-w-0 flex-1">
            <div class="flex justify-between gap-2">
              <span class="font-semibold text-navy truncate">{{ row.partyName || '—' }}</span>
              <span class="font-bold tabular-nums shrink-0" :class="row.direction === 'in' ? 'text-emerald-700' : 'text-orange-700'">₹{{ n2(row.amount) }}</span>
            </div>
            <div class="text-xs text-slate-500">
              {{ row.date }} · {{ row.direction === 'in' ? 'Received' : 'Paid' }}
              <span v-if="row.billNo"> · {{ row.billNo }}</span>
            </div>
            <div v-if="row.narration" class="text-xs text-slate-500 truncate">{{ row.narration }}</div>
            <div v-if="row.duplicateGroupId" class="text-[11px] font-bold text-rose-700">Duplicate</div>
          </div>
          <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs text-rose-700 shrink-0" :disabled="busy" @click="removeRow(row)">Remove</button>
        </div>
      </article>
      <p v-if="!visibleRows.length" class="text-center text-sm text-slate-400 py-6">No payment entries.</p>
    </div>

    <div class="hidden lg:block pp-card overflow-x-auto">
      <table class="w-full text-sm min-w-[960px]">
        <thead class="bg-slate-50 text-xs uppercase text-slate-500">
          <tr>
            <th class="p-3 w-8"></th>
            <th class="p-3 text-left">Date</th>
            <th class="p-3 text-center">Type</th>
            <th class="p-3 text-right">Amount</th>
            <th class="p-3 text-left">Party</th>
            <th class="p-3 text-left">Bill</th>
            <th class="p-3 text-left">Voucher</th>
            <th class="p-3 text-left">Narration</th>
            <th class="p-3 text-center">Dup.</th>
            <th class="p-3 text-right">Action</th>
          </tr>
        </thead>
        <tbody class="divide-y">
          <tr
            v-for="row in visibleRows"
            :key="row.id"
            :class="row.duplicateGroupId ? 'bg-rose-50/60' : ''"
          >
            <td class="p-3 text-center">
              <input type="checkbox" :checked="selected.has(row.id)" @change="toggleSelect(row.id)" />
            </td>
            <td class="p-3 font-mono text-xs whitespace-nowrap">{{ row.date }}</td>
            <td class="p-3 text-center">
              <span
                class="pp-badge text-[10px]"
                :class="row.direction === 'in' ? 'bg-emerald-100 text-emerald-800' : 'bg-orange-100 text-orange-800'"
              >{{ row.direction === 'in' ? 'IN' : 'OUT' }}</span>
            </td>
            <td class="p-3 text-right font-mono font-semibold">₹{{ n2(row.amount) }}</td>
            <td class="p-3">{{ row.partyName || '—' }}</td>
            <td class="p-3 font-mono text-xs">{{ row.billNo }}</td>
            <td class="p-3 font-mono text-xs">{{ row.voucherNo }}</td>
            <td class="p-3 text-xs text-slate-600 max-w-[14rem] truncate" :title="row.narration">{{ row.narration }}</td>
            <td class="p-3 text-center">
              <span
                v-if="row.duplicateGroupId"
                class="pp-badge text-[10px] bg-rose-100 text-rose-800"
                :title="row.duplicateLabel"
              >DUP</span>
            </td>
            <td class="p-3 text-right">
              <button
                type="button"
                class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs text-rose-700"
                :disabled="busy"
                title="Remove payment"
                @click="removeRow(row)"
              >↩️</button>
            </td>
          </tr>
          <tr v-if="!visibleRows.length">
            <td colspan="10" class="p-8 text-center text-slate-400">No payment entries.</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
