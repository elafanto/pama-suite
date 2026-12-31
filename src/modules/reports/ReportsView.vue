<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useInvoiceStore } from '@/stores/invoices'
import { usePartyStore } from '@/stores/parties'
import { useItemStore } from '@/stores/items'
import { usePurchaseStore } from '@/stores/purchases'
import { useAccountingStore } from '@/stores/accounting'
import { useFirmStore } from '@/stores/firm'
import { db } from '@/data/db'
import {
  filterInvoices, gstrB2B, gstrB2C, gstrHsnSummary, outstandingAging,
  cashBookFromVouchers, ewayInvoices, itemSalesReport, getStateName, getStateCode,
} from '@/services/reports'
import { downloadGstrOfflineExcel, downloadGstrOfflineJson, periodMonthBounds, previewGstr1Json, type GstrJsonReview } from '@/services/gstrExport'
import { gstr1PortalJsonFromExcel, downloadJsonFile, periodToGstrFp } from '@/services/gstrJson'
import {
  buildSalesPurchaseSummary,
  resolvePeriodBounds,
  type SalesPurchasePeriodPreset,
} from '@/services/salesPurchaseReport'
import { buildSalesCompare, type SalesGrain } from '@/services/salesCompare'
import SalesCompareChart from '@/components/SalesCompareChart.vue'
import { downloadSalesPurchaseExcel } from '@/services/salesPurchaseExcel'
import { recentActivity } from '@/services/activityLog'
import { displayGstinForInvoice } from '@/services/invoiceDisplay'
import { isDeliveryChallan } from '@/services/invoiceDoc'
import type { ActivityLog } from '@/types/models'
import type { Invoice } from '@/types/models'

const tab = ref<'sales' | 'b2b' | 'b2c' | 'hsn' | 'items' | 'outstanding' | 'cashbook' | 'eway' | 'json' | 'activity' | 'deleted'>('sales')
const from = ref('')
const to = ref('')
const gstrMonth = ref(new Date().toISOString().slice(0, 7))
const gstrJsonReview = ref<GstrJsonReview | null>(null)
const gstrJsonReviewError = ref('')
const gstrJsonChecking = ref(false)
const salesPreset = ref<SalesPurchasePeriodPreset>('this_fy')
const salesMonth = ref(new Date().toISOString().slice(0, 7))
const salesView = ref<'month' | 'year' | 'register'>('month')
const salesGrain = ref<SalesGrain>('month')
const registerSide = ref<'sales' | 'purchases'>('sales')

const invoiceStore = useInvoiceStore()
const partyStore = usePartyStore()

function partyKhataTo(name: string) {
  const party = partyStore.list.find((row) => !row.is_deleted && row.name.trim().toLowerCase() === name.trim().toLowerCase())
  return { path: '/accounting', query: { tab: 'partyLedger', ...(party ? { partyId: party.id } : {}) } }
}
const itemStore = useItemStore()
const purchaseStore = usePurchaseStore()
const accountingStore = useAccountingStore()
const firmStore = useFirmStore()

const activity = ref<ActivityLog[]>([])
const activitySearch = ref('')
const activityEntityFilter = ref('all')
const activityPage = ref(1)
const ACTIVITY_PAGE_SIZE = 50

function reportTabClass(id: typeof tab.value) {
  return tab.value === id
    ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-accent text-white'
    : 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 text-slate-600'
}
const filteredActivity = computed(() => {
  const q = activitySearch.value.toLowerCase().trim()
  const ef = activityEntityFilter.value
  return activity.value.filter((a) => {
    if (ef !== 'all' && a.entity_type !== ef) return false
    if (!q) return true
    return (a.summary || '').toLowerCase().includes(q) || (a.action || '').toLowerCase().includes(q)
  })
})
const pagedActivity = computed(() => {
  const start = (activityPage.value - 1) * ACTIVITY_PAGE_SIZE
  return filteredActivity.value.slice(start, start + ACTIVITY_PAGE_SIZE)
})
const activityTotalPages = computed(() => Math.max(1, Math.ceil(filteredActivity.value.length / ACTIVITY_PAGE_SIZE)))

function reportInvoiceGst(b: Invoice) {
  const live = b.party_id ? partyStore.list.find((p) => !p.is_deleted && p.id === b.party_id) : undefined
  return displayGstinForInvoice(b, live) || '—'
}

const ACTION_COLOR: Record<string, string> = {
  create: 'bg-emerald-100 text-emerald-700',
  update: 'bg-blue-100 text-blue-700',
  delete: 'bg-red-100 text-red-700',
  cancel: 'bg-slate-200 text-slate-800',
  uncancel: 'bg-amber-100 text-amber-800',
  restore: 'bg-amber-100 text-amber-700',
}

const deletedTab = ref<'all' | 'bills' | 'parties' | 'items' | 'purchases' | 'templates'>('all')
const deletedRows = ref<{ type: string; name: string; id: string; date: string; entity: string }[]>([])

onMounted(async () => {
  await firmStore.load()
  await Promise.all([invoiceStore.load(), partyStore.load(), itemStore.load(), purchaseStore.load()])
  await accountingStore.load()
  applySalesPreset('this_fy')
  const firmId = firmStore.activeFirmId
  if (firmId) activity.value = await recentActivity(firmId, 2000)
  await loadDeleted()
})

async function loadDeleted() {
  const rows: typeof deletedRows.value = []
  const push = (
    type: string,
    entity: string,
    list: { id: string; name?: string; bill_no?: string; date?: string; updated_at?: string; is_deleted: boolean }[],
    nameFn: (x: typeof list[0]) => string,
  ) => {
    for (const r of list.filter(x => x.is_deleted)) {
      rows.push({ type, entity, id: r.id, name: nameFn(r), date: r.date || r.updated_at || '' })
    }
  }
  push('Bill', 'bills', await db.invoices.toArray(), r => r.bill_no || r.id)
  push('Party', 'parties', await db.parties.toArray(), r => r.name || r.id)
  push('Item', 'items', await db.items.toArray(), r => r.name || r.id)
  push('Purchase', 'purchases', await db.purchases.toArray(), r => r.bill_no || r.id)
  try {
    const tpl = JSON.parse(localStorage.getItem('pama_templates_suite') || '[]') as { id: string; name: string; deletedAt?: string }[]
    for (const t of tpl.filter(x => (x as any).deletedAt)) {
      rows.push({ type: 'Template', entity: 'templates', id: t.id, name: t.name, date: (t as any).deletedAt })
    }
  } catch { /* */ }
  deletedRows.value = rows.sort((a, b) => b.date.localeCompare(a.date))
}

const filteredDeleted = computed(() => {
  if (deletedTab.value === 'all') return deletedRows.value
  return deletedRows.value.filter(r => r.entity === deletedTab.value)
})

async function restoreDeleted(row: { entity: string; id: string; type: string }) {
  if (!confirm(`Restore this ${row.type}?`)) return
  if (row.entity === 'bills') await invoiceStore.restore(row.id)
  else if (row.entity === 'parties') await partyStore.restore(row.id)
  else if (row.entity === 'items') await itemStore.restore(row.id)
  else if (row.entity === 'purchases') await purchaseStore.restore(row.id)
  else if (row.entity === 'templates') {
    const raw = localStorage.getItem('pama_templates_suite')
    if (raw) {
      const list = JSON.parse(raw)
      const t = list.find((x: { id: string }) => x.id === row.id)
      if (t) delete t.deletedAt
      localStorage.setItem('pama_templates_suite', JSON.stringify(list))
    }
  }
  await loadDeleted()
  alert('Restored successfully')
}

const filtered = computed(() =>
  filterInvoices(invoiceStore.list, firmStore.activeFirmId, from.value || undefined, to.value || undefined)
)

const salesPeriod = computed(() =>
  resolvePeriodBounds(salesPreset.value, {
    from: from.value || undefined,
    to: to.value || undefined,
    month: salesPreset.value === 'custom' ? salesMonth.value : undefined,
  }),
)

const salesPurchaseSummary = computed(() =>
  buildSalesPurchaseSummary({
    invoices: invoiceStore.list,
    purchases: purchaseStore.list,
    firmId: firmStore.activeFirmId,
    period: salesPeriod.value,
  }),
)

const salesMonthRows = computed(() => {
  const s = salesPurchaseSummary.value
  const keys = [...new Set([...s.salesByMonth.map((r) => r.key), ...s.purchasesByMonth.map((r) => r.key)])].sort()
  return keys.map((key) => {
    const sales = s.salesByMonth.find((r) => r.key === key)
    const purchases = s.purchasesByMonth.find((r) => r.key === key)
    return {
      key,
      label: sales?.label || purchases?.label || key,
      salesBills: sales?.billCount || 0,
      salesTotal: sales?.grandTotal || 0,
      purchaseBills: purchases?.billCount || 0,
      purchaseTotal: purchases?.grandTotal || 0,
      net: Math.round(((sales?.grandTotal || 0) - (purchases?.grandTotal || 0)) * 100) / 100,
    }
  })
})

const salesCompare = computed(() =>
  buildSalesCompare(invoiceStore.list, firmStore.activeFirmId, salesGrain.value),
)

const salesYearRows = computed(() => {
  const s = salesPurchaseSummary.value
  const keys = [...new Set([...s.salesByYear.map((r) => r.key), ...s.purchasesByYear.map((r) => r.key)])].sort()
  return keys.map((key) => {
    const sales = s.salesByYear.find((r) => r.key === key)
    const purchases = s.purchasesByYear.find((r) => r.key === key)
    return {
      key,
      salesBills: sales?.billCount || 0,
      salesTotal: sales?.grandTotal || 0,
      purchaseBills: purchases?.billCount || 0,
      purchaseTotal: purchases?.grandTotal || 0,
      net: Math.round(((sales?.grandTotal || 0) - (purchases?.grandTotal || 0)) * 100) / 100,
    }
  })
})

function applySalesPreset(preset: SalesPurchasePeriodPreset) {
  salesPreset.value = preset
  if (preset === 'custom') return
  const bounds = resolvePeriodBounds(preset, { month: salesMonth.value })
  from.value = bounds.from || ''
  to.value = bounds.to || ''
}

function onSalesMonthPick() {
  salesPreset.value = 'custom'
  const bounds = resolvePeriodBounds('custom', { month: salesMonth.value })
  from.value = bounds.from || ''
  to.value = bounds.to || ''
}

function exportSalesPurchaseExcel() {
  const res = downloadSalesPurchaseExcel(salesPurchaseSummary.value, firmStore.activeFirm?.name)
  alert(
    `Excel downloaded: ${res.file}\n\n`
    + `Sales bills: ${res.salesBills} · Purchase bills: ${res.purchaseBills}\n`
    + `Sheets: Summary, Sales Register, Purchase Register, By Month, By FY, Party sheets.`,
  )
}

const b2bRows = computed(() => gstrB2B(filtered.value))
const b2cRows = computed(() => gstrB2C(filtered.value))
const hsnRows = computed(() => gstrHsnSummary(filtered.value))
const itemRows = computed(() => itemSalesReport(filtered.value))
const receivableDocs = computed(() => invoiceStore.list.filter((i) => {
  if (i.firm_id !== firmStore.activeFirmId || i.is_deleted || i.cancelled_at) return false
  // Job-work delivery challans are not receivables
  if (isDeliveryChallan(i)) return false
  if (from.value && i.date < from.value) return false
  if (to.value && i.date > to.value) return false
  return true
}))
const cashBookAccounts = computed(() => accountingStore.accounts.filter(a =>
  a.group === 'Current Assets' &&
  (a.code === '1001' || a.code === '1002' || a.name.toLowerCase().includes('bank') || a.name.toLowerCase().includes('cash'))
))
const agingRows = computed(() => outstandingAging(receivableDocs.value))
const cashRows = computed(() => cashBookFromVouchers(accountingStore.vouchers, {
  accounts: cashBookAccounts.value,
  from: from.value || undefined,
  to: to.value || undefined,
}))
const ewayRows = computed(() => ewayInvoices(filtered.value))

function n2(n: number) {
  return (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function exportCsv(filename: string, headers: string[], rows: string[][]) {
  const csv = [headers.join(','), ...rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n')
  const blob = new Blob([csv], { type: 'text/csv' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
}

function exportOutstanding() {
  exportCsv('Outstanding_Aging.csv',
    ['Customer', '0-30', '31-60', '61-90', '90+', 'Total', 'Bills'],
    agingRows.value.map(r => [r.customer, n2(r.d0_30), n2(r.d31_60), n2(r.d61_90), n2(r.d90plus), n2(r.total), String(r.billCount)]))
}

function exportItemSales() {
  exportCsv('Item_Sales.csv',
    ['Item', 'Bills', 'Qty', 'Value'],
    itemRows.value.map(r => [r.name, String(r.count), n2(r.qty), n2(r.value)]))
}

function gstrCountsAlert(kind: string, file: string, c: {
  b2b: number; b2cl: number; b2cs: number; hsnB2b: number; hsnB2c: number
  docsTotal: number; docsCancelled: number; cdnr: number; cdnur: number
}, docsSummary: { nature: string; srFrom: string; srTo: string; totalNumber: number; cancelled: number }[]) {
  const docsLines = docsSummary.length
    ? docsSummary.map((d) => `  ${d.nature}: ${d.srFrom}→${d.srTo} total ${d.totalNumber}, cancelled ${d.cancelled}`).join('\n')
    : '  (none)'
  alert(
    `GSTR-1 ${kind} downloaded (${gstrMonth.value}):\n${file}\n\n`
    + `B2B: ${c.b2b} · B2CL: ${c.b2cl} · B2CS: ${c.b2cs}\n`
    + `HSN B2B: ${c.hsnB2b} · HSN B2C: ${c.hsnB2c}\n`
    + `Docs Table 13: ${c.docsTotal} issued, ${c.docsCancelled} cancelled\n${docsLines}\n`
    + `CDNR: ${c.cdnr} · CDNUR: ${c.cdnur}`,
  )
}

async function exportGstrOffline() {
  const res = await downloadGstrOfflineExcel({
    firmId: firmStore.activeFirmId,
    period: gstrMonth.value,
    gstin: firmStore.activeFirm?.gst || '',
    firmName: firmStore.activeFirm?.name,
  })
  if (!res.ok) {
    alert(res.error)
    return
  }
  const bounds = periodMonthBounds(gstrMonth.value)
  from.value = bounds.from
  to.value = bounds.to
  gstrCountsAlert(`Excel (${res.usedOfficialTemplate ? 'official V2.2 template' : 'V2.2 sheets'})`, res.file, res.counts, res.docsSummary)
}

async function checkGstrJson() {
  tab.value = 'json'
  gstrJsonChecking.value = true
  gstrJsonReview.value = null
  gstrJsonReviewError.value = ''
  try {
    const res = await previewGstr1Json({
      firmId: firmStore.activeFirmId,
      period: gstrMonth.value,
      gstin: firmStore.activeFirm?.gst || '',
    })
    if ('error' in res) {
      gstrJsonReviewError.value = res.error
      return
    }
    gstrJsonReview.value = res
  } catch (e: any) {
    gstrJsonReviewError.value = e?.message || 'JSON check fail'
  } finally {
    gstrJsonChecking.value = false
  }
}

async function exportGstrJson() {
  if (!gstrJsonReview.value?.ok) return
  const res = await downloadGstrOfflineJson({
    firmId: firmStore.activeFirmId,
    period: gstrMonth.value,
    gstin: firmStore.activeFirm?.gst || '',
  })
  if (!res.ok) {
    await checkGstrJson()
    if (!gstrJsonReview.value?.ok) return
    alert(res.error)
    return
  }
  const bounds = periodMonthBounds(gstrMonth.value)
  from.value = bounds.from
  to.value = bounds.to
  gstrCountsAlert('JSON (GST portal format)', res.file, res.counts, res.docsSummary)
}

watch(gstrMonth, () => {
  gstrJsonReview.value = null
  gstrJsonReviewError.value = ''
})

/** Convert an already-downloaded GSTR-1 V2.2 Excel into portal JSON. */
async function convertGstrExcelToJson(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const buf = await file.arrayBuffer()
    const json = gstr1PortalJsonFromExcel(buf, {
      fileName: file.name,
      gstin: firmStore.activeFirm?.gst || undefined,
      period: gstrMonth.value || undefined,
    })
    const fp = json.fp || periodToGstrFp(gstrMonth.value)
    const outName = `GSTR1_${json.gstin}_${fp}.json`
    downloadJsonFile(outName, json)
    alert(`Excel → JSON ready:\n${outName}\n\nB2B parties: ${json.b2b?.length || 0}\nHSN B2B: ${json.hsn?.hsn_b2b?.length || 0}\nCDNUR: ${json.cdnur?.length || 0}`)
  } catch (e: any) {
    alert(e?.message || 'Excel → JSON convert fail')
  }
}
</script>

<template>
  <div class="p-4 sm:p-6 max-w-7xl mx-auto">
    <header class="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-2xl font-bold text-navy">Reports</h1>
        <p class="text-sm text-slate-500">Sales / Purchase summary, GSTR-1, Outstanding &amp; more</p>
      </div>
      <div class="flex gap-2 flex-wrap items-end">
        <div>
          <label class="pp-label">GSTR month</label>
          <input v-model="gstrMonth" type="month" class="pp-input !w-40" />
        </div>
        <button class="pp-btn pp-btn-primary !py-2" type="button" @click="exportGstrOffline">
          📥 GSTR-1 Excel (V2.2)
        </button>
        <button class="pp-btn pp-btn-ghost !py-2" type="button" :disabled="gstrJsonChecking" @click="checkGstrJson">
          {{ gstrJsonChecking ? 'Checking…' : '📄 GSTR-1 JSON' }}
        </button>
        <label class="pp-btn pp-btn-ghost !py-2 cursor-pointer">
          Excel → JSON
          <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" class="hidden" @change="convertGstrExcelToJson" />
        </label>
        <div><label class="pp-label">From</label><input v-model="from" type="date" class="pp-input !w-36" @change="salesPreset = 'custom'" /></div>
        <div><label class="pp-label">To</label><input v-model="to" type="date" class="pp-input !w-36" @change="salesPreset = 'custom'" /></div>
      </div>
    </header>

    <div v-if="tab === 'json'" class="pp-card p-4 mb-4 space-y-2 text-sm">
      <h2 class="font-bold text-navy">GSTR-1 JSON check — {{ gstrMonth }}</h2>
      <p v-if="gstrJsonReviewError" class="text-red-700 whitespace-pre-wrap">{{ gstrJsonReviewError }}</p>
      <template v-else-if="gstrJsonReview">
        <p v-if="gstrJsonReview.ok">
          <strong>{{ gstrJsonReview.included }}</strong> bills will be included in the JSON.
        </p>
        <p v-else>
          The file will not be created.
          <span v-if="gstrJsonReview.blocked.length"> Blocked by {{ gstrJsonReview.blocked.length }} bills. {{ gstrJsonReview.included }} bills are valid, but the file is created only when every bill passes.</span>
          <span v-else> A check below has failed.</span>
        </p>
        <ul class="space-y-1">
          <li v-for="check in gstrJsonReview.checks" :key="check.label" :class="check.ok ? 'text-emerald-800' : 'text-red-700'">
            {{ check.ok ? 'OK' : 'BLOCKED' }} — {{ check.label }}: {{ check.detail }}
          </li>
        </ul>
        <ul v-if="gstrJsonReview.blocked.length" class="text-red-800 text-xs space-y-1">
          <li v-for="row in gstrJsonReview.blocked" :key="row.billNo"><strong>{{ row.billNo }}</strong>: {{ row.reason }}</li>
        </ul>
        <button v-if="gstrJsonReview.ok" class="pp-btn pp-btn-primary !py-2" type="button" @click="exportGstrJson">
          JSON file download
        </button>
        <p v-else class="text-red-700 font-semibold">The file will not download. Fix the bills listed above first.</p>
      </template>
      <p v-else class="text-slate-600">Choose a month and tap GSTR-1 JSON above. The reason a bill is held will appear here.</p>
    </div>

    <div class="space-y-2 mb-4 border-b border-slate-200 pb-2">
      <div class="flex flex-wrap items-center gap-1">
        <span class="w-14 text-[10px] font-bold uppercase text-slate-400">Daily</span>
        <button type="button" :class="reportTabClass('outstanding')" @click="tab = 'outstanding'">Due</button>
        <button type="button" :class="reportTabClass('sales')" @click="tab = 'sales'">Sales</button>
        <button type="button" :class="reportTabClass('cashbook')" @click="tab = 'cashbook'">Cash book</button>
        <button type="button" :class="reportTabClass('items')" @click="tab = 'items'">Items</button>
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <span class="w-14 text-[10px] font-bold uppercase text-slate-400">GST</span>
        <button type="button" :class="reportTabClass('b2b')" @click="tab = 'b2b'">B2B</button>
        <button type="button" :class="reportTabClass('b2c')" @click="tab = 'b2c'">B2C</button>
        <button type="button" :class="reportTabClass('hsn')" @click="tab = 'hsn'">HSN</button>
        <button type="button" :class="reportTabClass('json')" @click="tab = 'json'">JSON</button>
        <button type="button" :class="reportTabClass('eway')" @click="tab = 'eway'">E-Way</button>
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <span class="w-14 text-[10px] font-bold uppercase text-slate-400">Older</span>
        <button type="button" :class="reportTabClass('activity')" @click="tab = 'activity'">Activity</button>
        <button type="button" :class="reportTabClass('deleted')" @click="tab = 'deleted'">Deleted</button>
      </div>
    </div>

    <!-- Sales & Purchases summary -->
    <div v-if="tab === 'sales'" class="space-y-4">
      <div class="pp-card p-4 space-y-3">
        <div class="flex flex-wrap gap-2 items-end justify-between">
          <div class="flex flex-wrap gap-2 items-end">
            <div>
              <label class="pp-label">Period</label>
              <div class="flex flex-wrap gap-1">
                <button
                  v-for="p in [
                    ['all','All time'],['this_month','This month'],['last_month','Last month'],
                    ['this_fy','This FY'],['last_fy','Last FY'],['this_calendar_year','Calendar year'],['custom','Custom']
                  ]"
                  :key="p[0]"
                  type="button"
                  class="px-2.5 py-1.5 rounded-lg text-xs font-semibold"
                  :class="salesPreset === p[0] ? 'bg-navy text-white' : 'bg-slate-100 text-slate-600'"
                  @click="applySalesPreset(p[0] as any)"
                >{{ p[1] }}</button>
              </div>
            </div>
            <div>
              <label class="pp-label">Pick month</label>
              <input v-model="salesMonth" type="month" class="pp-input !w-40" @change="onSalesMonthPick" />
            </div>
          </div>
          <button type="button" class="pp-btn pp-btn-primary !py-2" @click="exportSalesPurchaseExcel">
            📥 Excel (Sales + Purchase)
          </button>
        </div>
        <p class="text-xs text-slate-500">
          Showing <strong>{{ salesPeriod.label }}</strong>
          <span v-if="salesPeriod.from || salesPeriod.to">
            ({{ salesPeriod.from || '…' }} → {{ salesPeriod.to || '…' }})
          </span>
        </p>
      </div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Sales</div>
          <div class="text-xl font-bold text-emerald-700">₹{{ n2(salesPurchaseSummary.sales.grandTotal) }}</div>
          <div class="text-xs text-slate-500 mt-1">{{ salesPurchaseSummary.sales.billCount }} bills · Tax ₹{{ n2(salesPurchaseSummary.sales.tax) }}</div>
        </div>
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Purchases</div>
          <div class="text-xl font-bold text-orange-700">₹{{ n2(salesPurchaseSummary.purchases.grandTotal) }}</div>
          <div class="text-xs text-slate-500 mt-1">{{ salesPurchaseSummary.purchases.billCount }} bills · Tax ₹{{ n2(salesPurchaseSummary.purchases.tax) }}</div>
        </div>
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Net (Sales − Purchase)</div>
          <div class="text-xl font-bold" :class="salesPurchaseSummary.net >= 0 ? 'text-navy' : 'text-rose-700'">₹{{ n2(salesPurchaseSummary.net) }}</div>
        </div>
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Outstanding</div>
          <div class="text-sm font-semibold text-slate-700">Recv ₹{{ n2(salesPurchaseSummary.sales.outstanding) }}</div>
          <div class="text-sm font-semibold text-slate-700">Pay ₹{{ n2(salesPurchaseSummary.purchases.outstanding) }}</div>
        </div>
      </div>

      <div class="pp-card p-3 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-navy">Sales graph</h2>
          <div class="flex gap-1">
            <button
              v-for="g in [
                ['day', 'Day'],
                ['week', 'Week'],
                ['month', 'Month'],
                ['year', 'Year'],
              ]"
              :key="g[0]"
              type="button"
              class="px-2.5 py-1 rounded-lg text-xs font-semibold"
              :class="salesGrain === g[0] ? 'bg-navy text-white' : 'bg-slate-100 text-slate-600'"
              @click="salesGrain = g[0] as SalesGrain"
            >{{ g[1] }}</button>
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2 text-center">
          <div>
            <div class="text-[10px] uppercase tracking-wide text-slate-400">{{ salesCompare.currentName }}</div>
            <div class="text-sm font-bold text-emerald-700">₹{{ n2(salesCompare.currentTotal) }}</div>
          </div>
          <div>
            <div class="text-[10px] uppercase tracking-wide text-slate-400">{{ salesCompare.previousName }}</div>
            <div class="text-sm font-bold text-slate-700">₹{{ n2(salesCompare.previousTotal) }}</div>
          </div>
          <div>
            <div class="text-[10px] uppercase tracking-wide text-slate-400">Change</div>
            <div class="text-sm font-bold" :class="salesCompare.delta >= 0 ? 'text-emerald-700' : 'text-rose-700'">
              {{ salesCompare.delta >= 0 ? '+' : '' }}₹{{ n2(salesCompare.delta) }}
            </div>
            <div class="text-[11px]" :class="salesCompare.delta >= 0 ? 'text-emerald-700' : 'text-rose-700'">
              {{ salesCompare.deltaPct === null ? 'prior was 0' : `${salesCompare.deltaPct > 0 ? '+' : ''}${salesCompare.deltaPct}%` }}
            </div>
          </div>
        </div>
        <p class="text-[11px] leading-snug text-slate-500">{{ salesCompare.title }}</p>
        <SalesCompareChart
          :points="salesCompare.points"
          :grouped="salesCompare.grouped"
          :current-name="salesCompare.currentName"
          :previous-name="salesCompare.previousName"
        />
      </div>

      <div class="flex flex-wrap gap-1">
        <button
          v-for="v in [['month','Month-wise'],['year','Year-wise (FY)'],['register','Bill register']]"
          :key="v[0]"
          type="button"
          class="px-3 py-1.5 rounded-lg text-xs font-semibold"
          :class="salesView === v[0] ? 'bg-accent text-white' : 'bg-slate-100 text-slate-600'"
          @click="salesView = v[0] as any"
        >{{ v[1] }}</button>
      </div>

      <div v-if="salesView === 'month'" class="pp-card overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50">
              <th class="text-left p-2">Month</th>
              <th class="text-right p-2">Sales bills</th>
              <th class="text-right p-2">Sales ₹</th>
              <th class="text-right p-2">Purchase bills</th>
              <th class="text-right p-2">Purchase ₹</th>
              <th class="text-right p-2">Net ₹</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in salesMonthRows" :key="row.key" class="border-b border-slate-100">
              <td class="p-2 font-medium">{{ row.label }}</td>
              <td class="text-right p-2">{{ row.salesBills }}</td>
              <td class="text-right p-2 text-emerald-700">₹{{ n2(row.salesTotal) }}</td>
              <td class="text-right p-2">{{ row.purchaseBills }}</td>
              <td class="text-right p-2 text-orange-700">₹{{ n2(row.purchaseTotal) }}</td>
              <td class="text-right p-2 font-semibold">₹{{ n2(row.net) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!salesMonthRows.length" class="p-8 text-center text-slate-400">
          No sales or purchases in this period.
        </p>
      </div>

      <div v-else-if="salesView === 'year'" class="pp-card overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50">
              <th class="text-left p-2">Financial year</th>
              <th class="text-right p-2">Sales bills</th>
              <th class="text-right p-2">Sales ₹</th>
              <th class="text-right p-2">Purchase bills</th>
              <th class="text-right p-2">Purchase ₹</th>
              <th class="text-right p-2">Net ₹</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in salesYearRows" :key="row.key" class="border-b border-slate-100">
              <td class="p-2 font-medium">{{ row.key }}</td>
              <td class="text-right p-2">{{ row.salesBills }}</td>
              <td class="text-right p-2 text-emerald-700">₹{{ n2(row.salesTotal) }}</td>
              <td class="text-right p-2">{{ row.purchaseBills }}</td>
              <td class="text-right p-2 text-orange-700">₹{{ n2(row.purchaseTotal) }}</td>
              <td class="text-right p-2 font-semibold">₹{{ n2(row.net) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!salesYearRows.length" class="p-8 text-center text-slate-400">
          No sales or purchases in this period.
        </p>
      </div>

      <div v-else class="pp-card overflow-x-auto">
        <div class="flex flex-wrap gap-2 items-center justify-between p-3 border-b">
          <div class="flex gap-1">
            <button
              type="button"
              class="px-3 py-1.5 rounded-lg text-xs font-semibold"
              :class="registerSide === 'sales' ? 'bg-emerald-600 text-white' : 'bg-slate-100'"
              @click="registerSide = 'sales'"
            >Sales register</button>
            <button
              type="button"
              class="px-3 py-1.5 rounded-lg text-xs font-semibold"
              :class="registerSide === 'purchases' ? 'bg-orange-600 text-white' : 'bg-slate-100'"
              @click="registerSide = 'purchases'"
            >Purchase register</button>
          </div>
          <span class="text-xs text-slate-500">Excel includes both registers</span>
        </div>
        <table v-if="registerSide === 'sales'" class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50">
              <th class="text-left p-2">Date</th><th class="text-left p-2">Bill</th><th class="text-left p-2">Party</th>
              <th class="text-right p-2">Taxable</th><th class="text-right p-2">Tax</th><th class="text-right p-2">Total</th><th class="text-center p-2">Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in salesPurchaseSummary.salesRegister" :key="b.id" class="border-b border-slate-100">
              <td class="p-2">{{ b.date }}</td>
              <td class="p-2 font-mono text-xs">{{ b.bill_no }}</td>
              <td class="p-2">{{ b.party_name }}</td>
              <td class="text-right p-2">₹{{ n2(b.sub) }}</td>
              <td class="text-right p-2">₹{{ n2(b.total_tax) }}</td>
              <td class="text-right p-2 font-semibold">₹{{ n2(b.grand_total) }}</td>
              <td class="text-center p-2 text-xs">{{ b.pay_status }}</td>
            </tr>
          </tbody>
        </table>
        <table v-else class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50">
              <th class="text-left p-2">Date</th><th class="text-left p-2">Bill</th><th class="text-left p-2">Supplier</th>
              <th class="text-right p-2">Taxable</th><th class="text-right p-2">Tax</th><th class="text-right p-2">Total</th><th class="text-center p-2">Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in salesPurchaseSummary.purchaseRegister" :key="p.id" class="border-b border-slate-100">
              <td class="p-2">{{ p.date || p.received_date }}</td>
              <td class="p-2 font-mono text-xs">{{ p.bill_no }}</td>
              <td class="p-2">{{ p.supplier_name }}</td>
              <td class="text-right p-2">₹{{ n2(p.sub) }}</td>
              <td class="text-right p-2">₹{{ n2(p.total_tax) }}</td>
              <td class="text-right p-2 font-semibold">₹{{ n2(p.grand_total) }}</td>
              <td class="text-center p-2 text-xs">{{ p.pay_status }}</td>
            </tr>
          </tbody>
        </table>
        <p
          v-if="registerSide === 'sales' ? !salesPurchaseSummary.salesRegister.length : !salesPurchaseSummary.purchaseRegister.length"
          class="p-8 text-center text-slate-400"
        >No bills found in this period.</p>
      </div>
    </div>

    <!-- GSTR B2B -->
    <div v-if="tab === 'b2b'" class="pp-card overflow-x-auto">
      <p class="text-xs text-slate-500 mb-3 p-3 bg-blue-50 rounded">
        B2B invoices with buyer GSTIN — GSTR-1 Table 4A.
        <strong>GSTR-1 Excel (V2.2)</strong> = offline workbook;
        <strong>GSTR-1 JSON</strong> = GST portal / return ready-made JSON (same month data).
        <strong>Excel → JSON</strong> converts a downloaded V2.2 Excel into that JSON.
        Same-month deleted bills count only in Table 13 Cancelled, not in B2B/B2C/HSN.
        After filing, open <strong>Billing → Sales History</strong> and <strong>Lock</strong> that month.
      </p>
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th class="text-left p-2">Date</th><th>Invoice</th><th>Buyer</th><th>GSTIN</th><th>POS</th><th class="text-right">Taxable</th><th class="text-right">Tax</th><th class="text-right">Total</th></tr></thead>
        <tbody>
          <tr v-for="b in b2bRows" :key="b.id" class="border-b border-slate-100">
            <td class="p-2">{{ b.date }}</td>
            <td>{{ b.bill_no }}</td>
            <td>{{ b.party_name }}</td>
            <td class="font-mono text-sm font-semibold">{{ reportInvoiceGst(b) }}</td>
            <td>{{ getStateName(getStateCode(b.party_snapshot?.gst || '')) }}</td>
            <td class="text-right">₹{{ n2(b.sub) }}</td>
            <td class="text-right">₹{{ n2(b.total_tax) }}</td>
            <td class="text-right font-semibold">₹{{ n2(b.grand_total) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!b2bRows.length" class="p-8 text-center text-slate-400">No B2B invoices in range</p>
    </div>

    <!-- GSTR B2C -->
    <div v-if="tab === 'b2c'" class="pp-card overflow-x-auto">
      <p class="text-xs text-slate-500 mb-3 p-3 bg-blue-50 rounded">B2C summary — GSTR-1 Table 7</p>
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th class="text-left p-2">Date</th><th>Invoice</th><th>Customer</th><th class="text-right">Taxable</th><th class="text-right">Total</th></tr></thead>
        <tbody>
          <tr v-for="b in b2cRows" :key="b.id" class="border-b border-slate-100">
            <td class="p-2">{{ b.date }}</td><td>{{ b.bill_no }}</td><td>{{ b.party_name }}</td>
            <td class="text-right">₹{{ n2(b.sub) }}</td><td class="text-right">₹{{ n2(b.grand_total) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- HSN -->
    <div v-if="tab === 'hsn'" class="pp-card overflow-x-auto">
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th>HSN</th><th>Description</th><th>UQC</th><th class="text-right">Qty</th><th class="text-right">Taxable</th><th class="text-right">Tax</th></tr></thead>
        <tbody>
          <tr v-for="r in hsnRows" :key="r.hsn" class="border-b"><td>{{ r.hsn }}</td><td>{{ r.desc }}</td><td>{{ r.uqc }}</td>
            <td class="text-right">{{ n2(r.qty) }}</td><td class="text-right">₹{{ n2(r.taxable) }}</td><td class="text-right">₹{{ n2(r.tax) }}</td></tr>
        </tbody>
      </table>
    </div>

    <!-- Item sales -->
    <div v-if="tab === 'items'" class="pp-card overflow-x-auto">
      <div class="flex justify-between items-center p-3 border-b">
        <span class="font-semibold">Item Sales</span>
        <button class="pp-btn pp-btn-primary !py-1.5 !text-xs" @click="exportItemSales">📥 Export CSV</button>
      </div>
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th>Item</th><th class="text-right">Bills</th><th class="text-right">Qty</th><th class="text-right">Value</th></tr></thead>
        <tbody>
          <tr v-for="r in itemRows" :key="r.name" class="border-b"><td>{{ r.name }}</td><td class="text-right">{{ r.count }}</td><td class="text-right">{{ n2(r.qty) }}</td><td class="text-right">₹{{ n2(r.value) }}</td></tr>
        </tbody>
      </table>
    </div>

    <!-- Outstanding -->
    <div v-if="tab === 'outstanding'" class="space-y-2">
      <div class="flex justify-between items-center px-1">
        <span class="font-semibold text-sm">Customer Outstanding</span>
        <button class="pp-btn pp-btn-primary !py-1 !text-xs" @click="exportOutstanding">CSV</button>
      </div>
      <div class="lg:hidden space-y-2">
        <RouterLink
          v-for="r in agingRows"
          :key="r.customer"
          class="pp-card p-2 block no-underline text-navy"
          :to="partyKhataTo(r.customer)"
        >
          <div class="flex items-baseline justify-between gap-2">
            <div class="truncate font-semibold">{{ r.customer }}</div>
            <div class="shrink-0 font-bold text-rose-700">₹{{ n2(r.total) }}</div>
          </div>
          <div class="text-[11px] text-slate-500">{{ r.billCount }} bills · 90+ ₹{{ n2(r.d90plus) }}</div>
        </RouterLink>
        <p v-if="!agingRows.length" class="pp-card p-6 text-center text-emerald-700 text-sm">All bills are paid.</p>
      </div>
      <div class="hidden lg:block pp-card overflow-x-auto">
        <table class="w-full text-sm">
          <thead><tr class="border-b bg-slate-50"><th class="text-left p-2">Customer</th><th class="text-right">0-30</th><th class="text-right">31-60</th><th class="text-right">61-90</th><th class="text-right">90+</th><th class="text-right">Total</th><th class="text-right">Bills</th></tr></thead>
          <tbody>
            <tr v-for="r in agingRows" :key="'d'+r.customer" class="border-b">
              <td class="p-2 font-medium">
                <RouterLink class="text-navy no-underline" :to="partyKhataTo(r.customer)">{{ r.customer }}</RouterLink>
              </td>
              <td class="text-right">₹{{ n2(r.d0_30) }}</td><td class="text-right">₹{{ n2(r.d31_60) }}</td>
              <td class="text-right">₹{{ n2(r.d61_90) }}</td><td class="text-right text-red-600">₹{{ n2(r.d90plus) }}</td>
              <td class="text-right font-bold">₹{{ n2(r.total) }}</td><td class="text-right">{{ r.billCount }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!agingRows.length" class="p-8 text-center text-emerald-700">All bills are paid.</p>
      </div>
    </div>

    <!-- Cash book -->
    <div v-if="tab === 'cashbook'" class="pp-card overflow-x-auto">
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th>Date</th><th>Voucher</th><th>Narration</th><th class="text-right">Dr</th><th class="text-right">Cr</th><th class="text-right">Balance</th></tr></thead>
        <tbody>
          <tr v-for="(r, i) in cashRows" :key="i" class="border-b">
            <td>{{ r.date }}</td><td>{{ r.voucher_no }}</td><td>{{ r.narration }}</td>
            <td class="text-right">{{ r.debit ? n2(r.debit) : '' }}</td><td class="text-right">{{ r.credit ? n2(r.credit) : '' }}</td>
            <td class="text-right font-semibold">{{ n2(r.balance) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- E-way -->
    <div v-if="tab === 'eway'" class="pp-card overflow-x-auto">
      <table class="w-full text-sm">
        <thead><tr class="border-b"><th>Date</th><th>Bill</th><th>Party</th><th>E-Way No</th><th>Dest</th></tr></thead>
        <tbody>
          <tr v-for="b in ewayRows" :key="b.id" class="border-b">
            <td>{{ b.date }}</td><td>{{ b.bill_no }}</td><td>{{ b.party_name }}</td><td class="font-mono">{{ b.eway }}</td><td>{{ b.dest }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Activity -->
    <div v-if="tab === 'activity'" class="space-y-3">
      <div class="flex flex-wrap gap-2">
        <input v-model="activitySearch" class="pp-input max-w-xs" placeholder="Search activity…" />
        <select v-model="activityEntityFilter" class="pp-input max-w-[160px]">
          <option value="all">All types</option>
          <option value="invoice">Invoices</option>
          <option value="purchase">Purchases</option>
          <option value="party">Parties</option>
          <option value="item">Items</option>
        </select>
        <span class="ml-auto self-center text-sm text-slate-400">{{ filteredActivity.length }} records</span>
      </div>
      <div class="pp-card overflow-hidden">
        <table class="w-full text-sm">
          <thead class="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th class="text-left p-3">Time</th>
              <th class="text-left p-3">Action</th>
              <th class="text-left p-3">Type</th>
              <th class="text-left p-3">Summary</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in pagedActivity" :key="a.id" class="border-t border-slate-100 hover:bg-slate-50">
              <td class="p-3 text-slate-400 whitespace-nowrap text-xs">{{ a.created_at.slice(0,16).replace('T',' ') }}</td>
              <td class="p-3">
                <span :class="['pp-badge', ACTION_COLOR[a.action] || 'bg-slate-100 text-slate-600']">{{ a.action }}</span>
              </td>
              <td class="p-3 text-slate-600 capitalize">{{ a.entity_type }}</td>
              <td class="p-3 text-slate-700">{{ a.summary }}</td>
            </tr>
            <tr v-if="!pagedActivity.length">
              <td colspan="4" class="p-8 text-center text-slate-400">No activity logged yet</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="activityTotalPages > 1" class="flex items-center justify-center gap-2">
        <button class="pp-btn pp-btn-ghost !py-1.5" :disabled="activityPage <= 1" @click="activityPage--">← Prev</button>
        <span class="text-sm text-slate-500">Page {{ activityPage }} / {{ activityTotalPages }}</span>
        <button class="pp-btn pp-btn-ghost !py-1.5" :disabled="activityPage >= activityTotalPages" @click="activityPage++">Next →</button>
      </div>
    </div>

    <!-- Deleted -->
    <div v-if="tab === 'deleted'" class="space-y-3">
      <div class="flex flex-wrap gap-1">
        <button
          v-for="t in [['all','All'],['bills','Bills'],['parties','Parties'],['items','Items'],['purchases','Purchases'],['templates','Templates']]"
          :key="t[0]"
          :class="['px-3 py-1 rounded-lg text-xs font-semibold', deletedTab === t[0] ? 'bg-accent text-white' : 'bg-slate-100']"
          @click="deletedTab = t[0] as typeof deletedTab"
        >{{ t[1] }}</button>
      </div>
      <div class="pp-card overflow-x-auto">
        <table class="w-full text-sm">
          <thead><tr class="border-b"><th>Type</th><th>Name</th><th>Date</th><th class="text-right">Action</th></tr></thead>
          <tbody>
            <tr v-for="r in filteredDeleted" :key="r.id + r.entity" class="border-b">
              <td>{{ r.type }}</td><td>{{ r.name }}</td><td>{{ r.date.slice(0, 10) }}</td>
              <td class="text-right"><button class="pp-btn pp-btn-success !py-1 text-xs" @click="restoreDeleted(r)">Restore</button></td>
            </tr>
          </tbody>
        </table>
        <p v-if="!filteredDeleted.length" class="p-6 text-center text-slate-400">No deleted records in this tab</p>
      </div>
    </div>
  </div>
</template>
