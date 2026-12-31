<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { isDeliveryChallan } from '@/services/invoiceDoc'
import { useInvoiceStore } from '@/stores/invoices'
import { usePurchaseStore } from '@/stores/purchases'
import { usePartyStore } from '@/stores/parties'
import { useItemStore } from '@/stores/items'
import { useFirmStore } from '@/stores/firm'
import { useProductionStore } from '@/stores/production'
import { outstandingAging, totalVendorPayable } from '@/services/reports'
import { listItemStockMovements } from '@/services/inventoryLedger'
import { computeStock, stockSummary } from '@/services/stock'
import type { Invoice, ItemStockMovement } from '@/types/models'
import DashboardTodoPanel from './DashboardTodoPanel.vue'
import DashboardSalesPeek from './DashboardSalesPeek.vue'

const invoiceStore = useInvoiceStore()
const purchaseStore = usePurchaseStore()
const partiesStore = usePartyStore()
const itemsStore = useItemStore()
const firmStore = useFirmStore()
const productionStore = useProductionStore()
const movements = ref<ItemStockMovement[]>([])
const LOW_REEL_KG = 50

onMounted(async () => {
  await Promise.all([invoiceStore.load(), purchaseStore.load(), partiesStore.load(), itemsStore.load(), productionStore.load()])
  movements.value = await listItemStockMovements(firmStore.activeFirmId)
})

const today = new Date().toISOString().slice(0, 10)
const monthPrefix = today.slice(0, 7)
const prevMonthPrefix = (() => {
  const d = new Date(); d.setMonth(d.getMonth() - 1)
  return d.toISOString().slice(0, 7)
})()

const stockRows = computed(() => {
  const firmId = firmStore.activeFirmId
  const bills = invoiceStore.list.filter(b => b.firm_id === firmId && isInvoiceActive(b))
  const purchases = purchaseStore.list.filter(p => p.firm_id === firmId && !p.is_deleted)
  return computeStock(itemsStore.list, purchases, bills, firmId, movements.value)
})

const lowItemAlerts = computed(() =>
  stockRows.value
    .filter((r) => r.status !== 'ok')
    .sort((a, b) => a.onHand - b.onHand)
    .slice(0, 5),
)

const lowReelAlerts = computed(() =>
  productionStore.reels
    .filter((r) => r.firm_id === firmStore.activeFirmId && !r.is_deleted && r.status === 'active' && Number(r.current_weight) > 0 && Number(r.current_weight) <= LOW_REEL_KG)
    .sort((a, b) => Number(a.current_weight) - Number(b.current_weight))
    .slice(0, 5),
)

const stats = computed(() => {
  const firmId = firmStore.activeFirmId
  const bills = invoiceStore.list.filter(b => b.firm_id === firmId && isInvoiceActive(b) && !isDeliveryChallan(b))
  const purchases = purchaseStore.list.filter(p => p.firm_id === firmId && !p.is_deleted)
  const aging = outstandingAging(bills)
  const totalOut = aging.reduce((s, r) => s + r.total, 0)
  const payable = totalVendorPayable(purchases)
  const unpaidCount = aging.reduce((s, r) => s + r.billCount, 0)
  const salesToday = bills.filter(b => b.date === today).reduce((s, b) => s + b.grand_total, 0)
  const salesMonth = bills.filter(b => b.date.startsWith(monthPrefix)).reduce((s, b) => s + b.grand_total, 0)
  const salesPrevMonth = bills.filter(b => b.date.startsWith(prevMonthPrefix)).reduce((s, b) => s + b.grand_total, 0)
  const purchasesToday = purchases.filter(p => p.date === today).reduce((s, p) => s + p.grand_total, 0)
  const purchasesMonth = purchases.filter(p => p.date.startsWith(monthPrefix)).reduce((s, p) => s + p.grand_total, 0)
  const stock = stockSummary(stockRows.value)
  const momPct = salesPrevMonth > 0 ? Math.round(((salesMonth - salesPrevMonth) / salesPrevMonth) * 100) : null
  return {
    bills: bills.length,
    parties: partiesStore.list.filter(p => p.firm_id === firmId && !p.is_deleted).length,
    items: itemsStore.list.filter(i => i.firm_id === firmId && !i.is_deleted).length,
    outstanding: totalOut,
    payable,
    unpaidCount,
    salesToday,
    salesMonth,
    salesPrevMonth,
    momPct,
    purchasesToday,
    purchasesMonth,
    netMonth: salesMonth - purchasesMonth,
    lowStock: stock.lowStock + stock.outOfStock,
    lowReels: productionStore.reels.filter((r) => r.firm_id === firmId && !r.is_deleted && r.status === 'active' && Number(r.current_weight) > 0 && Number(r.current_weight) <= LOW_REEL_KG).length,
    stockValue: stock.totalValue,
  }
})

const topCustomers = computed(() => {
  const firmId = firmStore.activeFirmId
  const bills = invoiceStore.list.filter(b => b.firm_id === firmId && isInvoiceActive(b) && !isDeliveryChallan(b))
  return outstandingAging(bills).slice(0, 5)
})

const recentBills = computed(() => {
  const firmId = firmStore.activeFirmId
  return [...invoiceStore.list]
    .filter(b => b.firm_id === firmId && isInvoiceActive(b))
    .sort((a, b) => (b.created_at || b.date).localeCompare(a.created_at || a.date))
    .slice(0, 8) as Invoice[]
})

const dashFocus = ref<'' | 'due' | 'old' | 'reels'>('')

function billDue(inv: Invoice) {
  if (!isInvoiceActive(inv) || isDeliveryChallan(inv)) return 0
  if (String(inv.doc_type || 'INVOICE').toUpperCase() === 'CREDIT_NOTE') return 0
  return Math.max(0, (inv.grand_total || 0) - (inv.amt_paid || 0))
}

const dueBills = computed(() => {
  const firmId = firmStore.activeFirmId
  return invoiceStore.list
    .filter((b) => b.firm_id === firmId && billDue(b) > 0.01)
    .sort((a, b) => a.date.localeCompare(b.date))
})

const oldBills = computed(() => {
  const cut = new Date()
  cut.setDate(cut.getDate() - 90)
  const iso = cut.toISOString().slice(0, 10)
  return dueBills.value.filter((b) => b.date < iso)
})

const lowReelList = computed(() =>
  productionStore.reels
    .filter((r) => r.firm_id === firmStore.activeFirmId && !r.is_deleted && r.status === 'active' && Number(r.current_weight) > 0 && Number(r.current_weight) <= LOW_REEL_KG)
    .sort((a, b) => Number(a.current_weight) - Number(b.current_weight)),
)

function toggleDash(which: 'due' | 'old' | 'reels') {
  dashFocus.value = dashFocus.value === which ? '' : which
}

function n2(n: number) {
  return (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Shrink long INR amounts so KPI cards don't overflow. */
function moneyClass(n: number, base = 'text-2xl') {
  const digits = Math.abs(Math.round(n || 0)).toString().length
  if (digits >= 9) return 'text-base sm:text-lg'
  if (digits >= 7) return 'text-lg sm:text-xl'
  return base
}
</script>

<template>
  <div class="p-4 sm:p-6 max-w-[90rem] mx-auto">
    <header class="mb-6">
      <h1 class="text-2xl font-bold text-navy">Dashboard</h1>
      <p class="text-sm text-slate-500 mt-1">{{ firmStore.activeFirm?.name || 'Pama Business Suite' }}</p>
    </header>

    <div class="flex flex-col xl:flex-row gap-6 items-stretch">
      <div class="flex-1 min-w-0 order-2 xl:order-1">
    <!-- Headline KPIs -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
      <div class="pp-card p-4 bg-gradient-to-br from-navy to-primary text-white min-w-0 overflow-hidden">
        <div class="text-xs font-semibold text-sky-200 uppercase">Net (This Month)</div>
        <div class="font-extrabold mt-1 tabular-nums leading-tight break-words" :class="[moneyClass(stats.netMonth), stats.netMonth < 0 ? 'text-red-300' : 'text-white']">₹ {{ n2(stats.netMonth) }}</div>
        <div class="text-[11px] text-sky-300 mt-0.5">Sales − Purchases</div>
      </div>
      <div class="pp-card p-4 min-w-0 overflow-hidden">
        <div class="text-xs font-semibold text-slate-500 uppercase">Sales (Month)</div>
        <div class="font-extrabold text-teal-800 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.salesMonth)">₹ {{ n2(stats.salesMonth) }}</div>
        <div v-if="stats.momPct !== null" class="text-[11px] mt-0.5 font-semibold"
             :class="stats.momPct >= 0 ? 'text-emerald-600' : 'text-red-500'">
          {{ stats.momPct >= 0 ? '▲' : '▼' }} {{ Math.abs(stats.momPct) }}% vs last month
        </div>
        <div v-else class="text-[11px] text-slate-400 mt-0.5">no prior month data</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-red-400 min-w-0 overflow-hidden">
        <div class="text-xs font-semibold text-slate-500 uppercase">Receivable</div>
        <div class="font-extrabold text-red-600 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.outstanding)">₹ {{ n2(stats.outstanding) }}</div>
        <div class="text-[11px] text-slate-400 mt-0.5">{{ stats.unpaidCount }} unpaid bills</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-orange-400 min-w-0 overflow-hidden">
        <div class="text-xs font-semibold text-slate-500 uppercase">Payable</div>
        <div class="font-extrabold text-orange-600 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.payable)">₹ {{ n2(stats.payable) }}</div>
        <RouterLink to="/inventory" class="text-[11px] text-accent hover:underline mt-0.5 inline-block">
          {{ stats.lowStock }} items low/out of stock →
        </RouterLink>
        <RouterLink v-if="stats.lowReels" to="/production" class="text-[11px] text-amber-600 hover:underline mt-0.5 block">
          {{ stats.lowReels }} reels under {{ LOW_REEL_KG }} KG →
        </RouterLink>
      </div>
    </div>

    <DashboardSalesPeek />

    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
      <button type="button" class="pp-card p-4 text-left border-l-4 border-red-400" @click="toggleDash('due')">
        <div class="text-xs font-semibold text-slate-500 uppercase">Receivable</div>
        <div class="font-extrabold text-red-600 mt-1 tabular-nums" :class="moneyClass(stats.outstanding, 'text-xl')">₹ {{ n2(stats.outstanding) }}</div>
        <div class="text-[11px] text-slate-400 mt-0.5">{{ dueBills.length }} bills · tap to list</div>
      </button>
      <button type="button" class="pp-card p-4 text-left border-l-4 border-amber-500" @click="toggleDash('old')">
        <div class="text-xs font-semibold text-slate-500 uppercase">Older than 90 days</div>
        <div class="text-xl font-extrabold text-amber-700 mt-1">{{ oldBills.length }}</div>
        <div class="text-[11px] text-slate-400 mt-0.5">Open bills · tap to list</div>
      </button>
      <button type="button" class="pp-card p-4 text-left border-l-4 border-orange-400" @click="toggleDash('reels')">
        <div class="text-xs font-semibold text-slate-500 uppercase">Reels under {{ LOW_REEL_KG }} kg</div>
        <div class="text-xl font-extrabold text-orange-700 mt-1">{{ lowReelList.length }}</div>
        <div class="text-[11px] text-slate-400 mt-0.5">Tap to list</div>
      </button>
    </div>

    <div v-if="dashFocus" class="pp-card p-4 mb-6">
      <h2 class="text-sm font-bold text-navy mb-2">
        {{ dashFocus === 'due' ? 'Open bills' : dashFocus === 'old' ? 'Open for more than 90 days' : 'Low-stock reels' }}
      </h2>
      <div v-if="dashFocus !== 'reels'" class="divide-y text-sm">
        <RouterLink
          v-for="b in (dashFocus === 'due' ? dueBills : oldBills).slice(0, 12)"
          :key="b.id"
          :to="{ path: '/billing', query: { tab: 'history', party: b.party_name } }"
          class="flex justify-between gap-3 py-2 no-underline text-navy"
        >
          <span class="min-w-0">
            <span class="font-semibold">{{ b.bill_no }}</span>
            <span class="block text-xs text-slate-500 truncate">{{ b.party_name }} · {{ b.date }}</span>
          </span>
          <span class="font-semibold text-rose-700 shrink-0">₹ {{ n2(billDue(b)) }}</span>
        </RouterLink>
        <p v-if="!(dashFocus === 'due' ? dueBills : oldBills).length" class="text-sm text-slate-400 py-2">No bills.</p>
        <p v-else-if="(dashFocus === 'due' ? dueBills : oldBills).length > 12" class="text-xs text-slate-500 pt-2">
          and {{ (dashFocus === 'due' ? dueBills : oldBills).length - 12 }} more · full list is in Sales History
        </p>
      </div>
      <div v-else class="divide-y text-sm">
        <RouterLink
          v-for="reel in lowReelList"
          :key="reel.id"
          to="/paper-reels"
          class="flex justify-between gap-3 py-2 no-underline text-navy"
        >
          <span class="font-semibold">{{ reel.reel_no }} <span class="font-normal text-slate-500">{{ reel.deckle_size }} / {{ reel.gsm }} GSM</span></span>
          <span class="text-amber-800">{{ n2(reel.current_weight) }} KG</span>
        </RouterLink>
        <p v-if="!lowReelList.length" class="text-sm text-slate-400 py-2">No low-stock reels.</p>
      </div>
    </div>

    <div v-if="lowItemAlerts.length || lowReelAlerts.length" class="pp-card p-4 border border-amber-200 bg-amber-50 mb-6">
      <div class="flex items-start justify-between gap-3 mb-3">
        <div>
          <h2 class="font-bold text-amber-900">Stock Alerts</h2>
          <p class="text-xs text-amber-800">Tracked items at reorder/out-of-stock and active reels at or below {{ LOW_REEL_KG }} KG.</p>
        </div>
        <RouterLink to="/inventory" class="text-xs font-semibold text-amber-700 hover:underline">Review inventory →</RouterLink>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
        <div>
          <h3 class="text-xs font-bold uppercase text-amber-700 mb-2">Items</h3>
          <div v-if="!lowItemAlerts.length" class="text-xs text-amber-700/80">No tracked item alerts.</div>
          <div v-for="item in lowItemAlerts" :key="item.itemId" class="flex justify-between gap-3 border-t border-amber-200/70 py-1.5">
            <span class="font-semibold text-navy">{{ item.name }}</span>
            <span :class="item.status === 'out' ? 'text-red-700 font-bold' : 'text-amber-800'">
              {{ item.status === 'out' ? 'Out' : 'Low' }} · {{ n2(item.onHand) }} {{ item.unit }}
            </span>
          </div>
        </div>
        <div>
          <h3 class="text-xs font-bold uppercase text-amber-700 mb-2">Paper Reels</h3>
          <div v-if="!lowReelAlerts.length" class="text-xs text-amber-700/80">No low reel alerts.</div>
          <div v-for="reel in lowReelAlerts" :key="reel.id" class="flex justify-between gap-3 border-t border-amber-200/70 py-1.5">
            <span class="font-semibold text-navy">{{ reel.reel_no }} <span class="font-normal text-slate-500">{{ reel.deckle_size }} / {{ reel.gsm }} GSM</span></span>
            <span class="text-amber-800">{{ n2(reel.current_weight) }} KG</span>
          </div>
        </div>
      </div>
    </div>

    <div class="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 mb-6">
      <div class="pp-card p-4 border-l-4 border-emerald-500 min-w-0 overflow-hidden">
        <div class="text-xs font-bold text-slate-500 uppercase">Sales Today</div>
        <div class="font-bold text-emerald-700 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.salesToday, 'text-xl')">₹ {{ n2(stats.salesToday) }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-blue-500 min-w-0 overflow-hidden">
        <div class="text-xs font-bold text-slate-500 uppercase">Purchases Today</div>
        <div class="font-bold text-blue-700 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.purchasesToday, 'text-xl')">₹ {{ n2(stats.purchasesToday) }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-indigo-500 min-w-0 overflow-hidden">
        <div class="text-xs font-bold text-slate-500 uppercase">Purchases (Month)</div>
        <div class="font-bold text-indigo-800 mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.purchasesMonth, 'text-xl')">₹ {{ n2(stats.purchasesMonth) }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-accent min-w-0">
        <div class="text-xs font-bold text-slate-500 uppercase">Total Bills</div>
        <div class="text-2xl font-bold text-navy mt-1">{{ stats.bills }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-emerald-500 min-w-0">
        <div class="text-xs font-bold text-slate-500 uppercase">Parties</div>
        <div class="text-2xl font-bold text-navy mt-1">{{ stats.parties }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-indigo-500 min-w-0">
        <div class="text-xs font-bold text-slate-500 uppercase">Items</div>
        <div class="text-2xl font-bold text-navy mt-1">{{ stats.items }}</div>
      </div>
      <div class="pp-card p-4 border-l-4 border-amber-400 min-w-0 overflow-hidden col-span-2 lg:col-span-1">
        <div class="text-xs font-bold text-slate-500 uppercase">Stock Value</div>
        <div class="font-bold text-navy mt-1 tabular-nums leading-tight break-words" :class="moneyClass(stats.stockValue, 'text-xl')">₹ {{ n2(stats.stockValue) }}</div>
        <RouterLink to="/inventory" class="text-[11px] text-accent hover:underline">View inventory →</RouterLink>
      </div>
    </div>

    <div v-if="topCustomers.length" class="mb-8">
      <h2 class="text-sm font-bold text-slate-500 uppercase mb-3">Top Outstanding Customers</h2>
      <div class="pp-card overflow-hidden">
        <table class="w-full text-sm">
          <thead class="bg-slate-50 text-xs uppercase text-slate-500">
            <tr><th class="text-left p-3">Customer</th><th class="text-right p-3 hidden sm:table-cell">Bills</th><th class="text-right p-3 hidden md:table-cell">90+ days</th><th class="text-right p-3">Outstanding</th></tr>
          </thead>
          <tbody>
            <tr v-for="c in topCustomers" :key="c.customer" class="border-t border-slate-100">
              <td class="p-3 font-semibold text-navy">{{ c.customer }}</td>
              <td class="p-3 text-right hidden sm:table-cell text-slate-500">{{ c.billCount }}</td>
              <td class="p-3 text-right hidden md:table-cell" :class="c.d90plus > 0 ? 'text-red-600 font-semibold' : 'text-slate-400'">₹ {{ n2(c.d90plus) }}</td>
              <td class="p-3 text-right font-bold text-red-600">₹ {{ n2(c.total) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <h2 class="text-sm font-bold text-slate-500 uppercase mb-3">Recent Bills</h2>
    <div class="pp-card overflow-hidden mb-8">
      <table class="w-full text-sm">
        <thead class="bg-slate-50 text-xs uppercase text-slate-500">
          <tr><th class="text-left p-3">Date</th><th class="text-left p-3">Bill No</th><th class="text-left p-3">Customer</th><th class="text-right p-3">Total</th><th class="text-center p-3">Status</th></tr>
        </thead>
        <tbody>
          <tr v-for="b in recentBills" :key="b.id" class="border-t border-slate-100">
            <td class="p-3 text-slate-500">{{ b.date }}</td>
            <td class="p-3 font-semibold text-navy">{{ b.bill_no }}</td>
            <td class="p-3">{{ b.party_name }}</td>
            <td class="p-3 text-right">₹ {{ n2(b.grand_total) }}</td>
            <td class="p-3 text-center"><span class="pp-badge text-xs">{{ b.pay_status }}</span></td>
          </tr>
          <tr v-if="!recentBills.length"><td colspan="5" class="p-6 text-center text-slate-400">No bills yet</td></tr>
        </tbody>
      </table>
    </div>

    </div>

      <div class="w-full xl:w-[min(22rem,32%)] xl:min-w-[20rem] xl:max-w-md shrink-0 order-1 xl:order-2 xl:sticky xl:top-4 xl:self-start">
        <DashboardTodoPanel />
      </div>
    </div>
  </div>
</template>
