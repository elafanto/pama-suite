<script setup lang="ts">
/**
 * Screen-only sales peek, saved per firm and per month in this browser.
 * Not a bill and not synced. Other months are left as they were.
 * Remove later: delete this file and the <DashboardSalesPeek /> tag in DashboardView.vue.
 */
import { computed, ref } from 'vue'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { isDeliveryChallan } from '@/services/invoiceDoc'
import { useInvoiceStore } from '@/stores/invoices'
import { useFirmStore } from '@/stores/firm'

const KEY = 'pama_dash_sales_peek_v1'

type PeekRow = { add: string; remove: string }
type PeekDb = Record<string, Record<string, PeekRow>>

const invoiceStore = useInvoiceStore()
const firmStore = useFirmStore()
const month = ref(new Date().toISOString().slice(0, 7))
const db = ref<PeekDb>(readDb())

function readDb(): PeekDb {
  try {
    const raw = localStorage.getItem(KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeDb() {
  localStorage.setItem(KEY, JSON.stringify(db.value))
}

function money(raw: string) {
  const n = Number(String(raw).replace(/,/g, ''))
  return Number.isFinite(n) ? n : 0
}

const current = computed(() => db.value[firmStore.activeFirmId]?.[month.value] || { add: '', remove: '' })

const original = computed(() => {
  const firmId = firmStore.activeFirmId
  const prefix = month.value
  return invoiceStore.list
    .filter((b) => b.firm_id === firmId && isInvoiceActive(b) && !isDeliveryChallan(b) && (b.date || '').startsWith(prefix))
    .reduce((sum, b) => sum + (b.grand_total || 0), 0)
})

const adjusted = computed(() => original.value + money(current.value.add) - money(current.value.remove))
const saved = computed(() => !!(current.value.add.trim() || current.value.remove.trim()))

function n2(n: number) {
  return (n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
}

function monthLabel(period: string) {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return period
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
}

function setBox(which: 'add' | 'remove', value: string) {
  const firmId = firmStore.activeFirmId
  const period = month.value
  if (!firmId || !/^\d{4}-\d{2}$/.test(period)) return
  const firm = { ...(db.value[firmId] || {}) }
  const row = { ...(firm[period] || { add: '', remove: '' }), [which]: value }
  if (!row.add.trim() && !row.remove.trim()) delete firm[period]
  else firm[period] = row
  db.value = { ...db.value, [firmId]: firm }
  writeDb()
}

function onBox(which: 'add' | 'remove', event: Event) {
  setBox(which, (event.target as HTMLInputElement).value)
}

function clearMonth() {
  const firmId = firmStore.activeFirmId
  const period = month.value
  if (!firmId || !db.value[firmId]?.[period]) return
  const firm = { ...db.value[firmId] }
  delete firm[period]
  db.value = { ...db.value, [firmId]: firm }
  writeDb()
}
</script>

<template>
  <section class="pp-card p-3 mb-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-xs font-semibold text-slate-500">Sales preview — recorded figures are not changed</div>
      <input v-model="month" type="month" class="pp-input !w-36 !py-1 text-sm" />
    </div>
    <div class="mt-2 grid grid-cols-2 gap-2">
      <label class="block">
        <span class="text-[11px] font-semibold text-emerald-700">Add</span>
        <input :value="current.add" inputmode="decimal" class="pp-input mt-0.5 !py-1.5 text-sm" placeholder="0" @input="onBox('add', $event)" />
      </label>
      <label class="block">
        <span class="text-[11px] font-semibold text-rose-700">Remove</span>
        <input :value="current.remove" inputmode="decimal" class="pp-input mt-0.5 !py-1.5 text-sm" placeholder="0" @input="onBox('remove', $event)" />
      </label>
    </div>
    <div class="mt-2 grid grid-cols-2 gap-2 text-sm">
      <div>
        <div class="text-[11px] text-slate-400">Original</div>
        <div class="font-semibold tabular-nums text-slate-700">₹ {{ n2(original) }}</div>
      </div>
      <div class="text-right">
        <div class="text-[11px] text-slate-400">After add and remove</div>
        <div class="font-bold tabular-nums" :class="adjusted < 0 ? 'text-rose-700' : 'text-teal-800'">₹ {{ n2(adjusted) }}</div>
      </div>
    </div>
    <p class="mt-2 text-[11px]" :class="saved ? 'text-emerald-700' : 'text-slate-400'">
      {{ saved ? `Saved for ${monthLabel(month)}. It does not apply to other months.` : 'Nothing saved for this month yet.' }}
    </p>
    <button v-if="saved" type="button" class="mt-1 text-[11px] text-slate-400 underline" @click="clearMonth">Clear this month’s add and remove</button>
  </section>
</template>
