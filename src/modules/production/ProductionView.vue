<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useFirmStore } from '@/stores/firm'
import { usePartyStore } from '@/stores/parties'
import { useItemStore } from '@/stores/items'
import { useProductionStore } from '@/stores/production'
import { normalizePartyName } from '@/services/partyPaymentAllocation'
import { normalizePaperType, normalizeReelColor, productionBalance, REEL_LOW_STOCK_KG, reelColorLabel, reelInventorySummary, resolveConsumableFeed, resolveRemainingWeightUpdate, resolveDecklePair, deckleFromMm, deckleFromInch, formatDeckleDisplay, estimateReelWeightKg, REEL_CORE_DIA_MM, filterReelsForDeletion, filterReelLinkedMovements, buildReelConsumptionLookup, extractReelUseFromMovementNotes, STAGE_LABELS, STOCK_LABELS, CONSUMABLE_TYPES, consumableLotTotals, findDuplicateReelNosInList, findReelNosAlreadyInStock, normalizeInkColor, INK_COLOR_SUGGESTIONS, type ConsumableStockType, type ReelIntakeCondition, type ReelInventoryBreakdownRow } from '@/services/production'
import { downloadReelAbstractStockPdf, downloadReelLowStockPdf, downloadReelPhysicalVerificationPdf, downloadReelWiseCsv, downloadReelWiseStockPdf } from '@/services/reelStockPdf'
import { useTableSort } from '@/composables/useTableSort'
import type { ConsumableLot, PaperType, ProductionStage, ProductionStockType, ReelStock } from '@/types/models'

const firmStore = useFirmStore()
const partyStore = usePartyStore()
const itemStore = useItemStore()
const production = useProductionStore()
const route = useRoute()

type ProductionTab = 'jobs' | 'reels' | 'daily' | 'consumables' | 'reports'

const activeTab = ref<ProductionTab>(route.path === '/paper-reels' ? 'reels' : 'daily')
const breakdownBarEl = ref<HTMLElement | null>(null)
const stockBarEl = ref<HTMLElement | null>(null)
const breakdownHeadTop = ref(0)
const stockHeadTop = ref(0)
let reelBarObservers: ResizeObserver[] = []

function bindReelHeaderOffsets() {
  reelBarObservers.forEach((observer) => observer.disconnect())
  reelBarObservers = []
  const pairs: Array<[HTMLElement | null, { value: number }]> = [
    [breakdownBarEl.value, breakdownHeadTop],
    [stockBarEl.value, stockHeadTop],
  ]
  for (const [el, target] of pairs) {
    if (!el) continue
    const apply = () => { target.value = Math.ceil(el.getBoundingClientRect().height) }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    reelBarObservers.push(observer)
  }
}

watch(activeTab, (tab) => {
  if (tab !== 'reels') return
  nextTick(bindReelHeaderOffsets)
})
const selectedJobId = ref('')
const tabItems: { id: ProductionTab; label: string }[] = [
  { id: 'daily', label: 'Daily Entry' },
  { id: 'jobs', label: 'Jobs' },
  { id: 'reels', label: 'Paper Reels' },
  { id: 'consumables', label: 'Consumables' },
  { id: 'reports', label: 'Reports' },
]
const consumableTypes: ConsumableStockType[] = [...CONSUMABLE_TYPES]
const paperTypes: PaperType[] = ['KRAFT', 'DUPLEX']
const consumeRemarkDraft = ref('')
const lotConsumeDrafts = reactive<Record<string, { packs: number; weight: number; remark: string }>>({})
const remainingRemarkDrafts = reactive<Record<string, string>>({})

const jobForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  customer_name: '',
  customer_id: null as string | null,
  job_no: '',
  item_id: null as string | null,
  box_name: '',
  box_size: '',
  target_qty: 0,
  notes: '',
})

const stageForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  job_id: '',
  stage: 'corrugation' as ProductionStage,
  input_stock_type: 'raw_reel' as ProductionStockType,
  input_ref_id: '',
  input_qty: 0,
  input_weight: 0,
  output_stock_type: '2ply' as ProductionStockType,
  output_qty: 0,
  output_weight: 0,
  waste_qty: 0,
  waste_weight: 0,
  notes: '',
})

const manualConsumableForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  stock_type: 'glue' as ConsumableStockType,
  pack_size_kg: 25,
  qty: 0,
  weight: 0,
  ink_color: '',
  notes: '',
})

const consumableFeedForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  stock_type: 'glue' as ConsumableStockType,
  mode: 'partial' as 'full' | 'partial',
  qty: 0,
  weight: 0,
  ink_color: '',
  notes: '',
})

watch(
  () => [manualConsumableForm.pack_size_kg, manualConsumableForm.qty] as const,
  ([pack, bags]) => {
    const p = Number(pack) || 0
    const b = Number(bags) || 0
    if (p > 0 && b > 0) manualConsumableForm.weight = Math.round(p * b * 1000) / 1000
  },
)

const selectedReelIds = ref<string[]>([])
const remainingDrafts = reactive<Record<string, number>>({})
const remainingMode = reactive<Record<string, 'weight' | 'dia'>>({})
const remainingDiaDrafts = reactive<Record<string, number>>({})

type ManualReelLine = { reel_no: string; opening_weight: number }

const manualReelForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  paper_type: 'KRAFT' as PaperType,
  supplier_name: '',
  deckle_mm: 0,
  deckle_inch: 0,
  gsm: '',
  bf: '',
  color: 'NS',
  intake_condition: 'fresh' as ReelIntakeCondition,
  reel_count: 1,
  rate: 0,
  remark: '',
})
const manualReelLines = ref<ManualReelLine[]>([{ reel_no: '', opening_weight: 0 }])

function syncManualReelLines(count: number) {
  const n = Math.min(50, Math.max(1, Math.floor(Number(count) || 1)))
  manualReelForm.reel_count = n
  const prev = manualReelLines.value
  const next: ManualReelLine[] = []
  for (let i = 0; i < n; i++) {
    next.push(prev[i] ? { ...prev[i] } : { reel_no: '', opening_weight: 0 })
  }
  manualReelLines.value = next
}

watch(() => manualReelForm.reel_count, (c) => syncManualReelLines(c))

function onDeckleMmInput(v: number) {
  const pair = deckleFromMm(v)
  manualReelForm.deckle_mm = pair.deckle_mm
  manualReelForm.deckle_inch = pair.deckle_inch
}

function onDeckleInchInput(v: number) {
  const pair = deckleFromInch(v)
  manualReelForm.deckle_mm = pair.deckle_mm
  manualReelForm.deckle_inch = pair.deckle_inch
}

const editingReelId = ref<string | null>(null)
const editReelForm = reactive({
  reel_no: '',
  paper_type: 'KRAFT' as PaperType,
  supplier_name: '',
  deckle_mm: 0,
  deckle_inch: 0,
  gsm: '',
  bf: '',
  color: 'NS',
  intake_condition: 'fresh' as ReelIntakeCondition,
  remark: '',
  rate: 0,
})

function openEditReel(reel: ReelStock) {
  const pair = resolveDecklePair({
    deckle_mm: reel.deckle_mm,
    deckle_inch: reel.deckle_inch,
    deckle_size: reel.deckle_size,
  })
  editingReelId.value = reel.id
  editReelForm.reel_no = reel.reel_no || ''
  editReelForm.paper_type = paperTypeOf(reel)
  editReelForm.supplier_name = reel.supplier_name || ''
  editReelForm.deckle_mm = pair.deckle_mm
  editReelForm.deckle_inch = pair.deckle_inch
  editReelForm.gsm = reel.gsm || ''
  editReelForm.bf = reel.bf || ''
  editReelForm.color = normalizeReelColor(reel.color)
  editReelForm.intake_condition = reel.intake_condition === 'partial' ? 'partial' : 'fresh'
  editReelForm.remark = reel.remark || ''
  editReelForm.rate = Number(reel.rate) || 0
}

function closeEditReel() {
  editingReelId.value = null
}

function onEditDeckleMmInput(v: number) {
  const pair = deckleFromMm(v)
  editReelForm.deckle_mm = pair.deckle_mm
  editReelForm.deckle_inch = pair.deckle_inch
}

function onEditDeckleInchInput(v: number) {
  const pair = deckleFromInch(v)
  editReelForm.deckle_mm = pair.deckle_mm
  editReelForm.deckle_inch = pair.deckle_inch
}

async function saveEditReel() {
  if (!editingReelId.value) return
  if (!editReelForm.reel_no.trim()) return alert('Reel number required')
  if (!editReelForm.supplier_name.trim()) return alert('Paper mill required')
  if (!editReelForm.gsm.trim()) return alert('GSM required')
  if (!editReelForm.bf.trim()) return alert('BF required')
  const deckle = resolveDecklePair({
    deckle_mm: editReelForm.deckle_mm,
    deckle_inch: editReelForm.deckle_inch,
  })
  if (!deckle.deckle_mm && !deckle.deckle_inch) return alert('Deckle (mm or inch) required')
  try {
    await production.updateReelSpecs({
      reel_id: editingReelId.value,
      reel_no: editReelForm.reel_no.trim(),
      paper_type: editReelForm.paper_type,
      supplier_name: editReelForm.supplier_name.trim(),
      deckle_mm: deckle.deckle_mm,
      deckle_inch: deckle.deckle_inch,
      deckle_size: deckle.deckle_size,
      gsm: editReelForm.gsm.trim(),
      bf: editReelForm.bf.trim(),
      color: normalizeReelColor(editReelForm.color),
      intake_condition: editReelForm.intake_condition,
      remark: editReelForm.remark.trim() || undefined,
      rate: Number(editReelForm.rate) || 0,
    })
    closeEditReel()
  } catch (err: any) {
    alert(err?.message || 'Reel update nahi hua.')
  }
}

const reelFilters = reactive({
  /** Partial match on reel number (and mill / remark). */
  q: '',
  paper_type: '',
  gsm: '',
  bf: '',
  deckle: '',
  color: '',
  /** When false (default), only active reels. Check to include consumed. */
  showConsumed: false,
})

const reelCleanupForm = reactive({
  beforeDate: '',
  consumedOnlyBeforeDate: true,
})

const reportFilters = reactive({
  from: '',
  to: '',
  job_id: '',
})

const stagePairs: Record<ProductionStage, { input: ProductionStockType; output: ProductionStockType }> = {
  corrugation: { input: 'raw_reel', output: '2ply' },
  paper_cutting: { input: '2ply', output: 'cut_sheet' },
  pasting: { input: 'cut_sheet', output: 'pasted_sheet' },
  thin_blade: { input: 'pasted_sheet', output: 'trimmed_sheet' },
  printer_slotter: { input: 'trimmed_sheet', output: 'printed_sheet' },
  stitching: { input: 'printed_sheet', output: 'finished_box' },
  dispatch: { input: 'finished_box', output: 'finished_box' },
}

const stages = Object.keys(STAGE_LABELS) as ProductionStage[]
const stockTypes = Object.keys(STOCK_LABELS) as ProductionStockType[]
const openJobs = computed(() => production.jobs.filter((j) => j.status !== 'closed' && j.status !== 'dispatched'))
const selectedJob = computed(() => production.jobs.find((j) => j.id === stageForm.job_id) || null)
const activeReels = computed(() => production.reels.filter((r) => r.status === 'active' && r.current_weight > 0))

const reelFilterOptions = computed(() => {
  const uniq = (values: string[]) => Array.from(new Set(values.filter(Boolean))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return {
    reel_no: uniq(production.reels.map((r) => r.reel_no)),
    paper_type: uniq(production.reels.map((r) => paperTypeOf(r))),
    gsm: uniq(production.reels.map((r) => r.gsm)),
    bf: uniq(production.reels.map((r) => r.bf)),
    deckle: uniq(production.reels.map((r) => r.deckle_size)),
    color: uniq(production.reels.map((r) => normalizeReelColor(r.color))),
    mill: uniq(production.reels.map((r) => r.supplier_name)),
  }
})

const colorOptions = computed(() => {
  const base = ['NS', 'GY']
  return Array.from(new Set([...base, ...reelFilterOptions.value.color]))
})

const filteredReelsBase = computed(() => {
  const q = reelFilters.q.trim().toLowerCase()
  return production.reels.filter((reel) =>
    (!reelFilters.paper_type || paperTypeOf(reel) === reelFilters.paper_type) &&
    (!reelFilters.gsm || reel.gsm === reelFilters.gsm) &&
    (!reelFilters.bf || reel.bf === reelFilters.bf) &&
    (!reelFilters.deckle || reel.deckle_size === reelFilters.deckle) &&
    (!reelFilters.color || normalizeReelColor(reel.color) === reelFilters.color) &&
    (reelFilters.showConsumed || reel.status === 'active') &&
    (!q || `${reel.reel_no} ${reel.supplier_name || ''} ${reel.remark || ''}`.toLowerCase().includes(q)),
  )
})

type ReelSortKey =
  | 'reel_no'
  | 'paper_type'
  | 'mill'
  | 'deckle'
  | 'gsm'
  | 'bf'
  | 'color'
  | 'rate'
  | 'opening'
  | 'current'
  | 'status'

const reelSort = useTableSort<ReelSortKey>('reel_no', 'asc')
const filteredReels = reelSort.sortedFrom(filteredReelsBase, {
  reel_no: (r) => r.reel_no,
  paper_type: (r) => paperTypeOf(r),
  mill: (r) => r.supplier_name,
  deckle: (r) => Number(r.deckle_mm) || Number(r.deckle_inch) || r.deckle_size,
  gsm: (r) => Number(r.gsm) || r.gsm,
  bf: (r) => Number(r.bf) || r.bf,
  color: (r) => normalizeReelColor(r.color),
  rate: (r) => Number(r.rate) || 0,
  opening: (r) => r.opening_weight,
  current: (r) => r.current_weight,
  status: (r) => r.status,
})

function formatReelRate(rate: unknown): string {
  const n = Number(rate) || 0
  return n > 0 ? n2(n) : '—'
}

function deckleLabel(reel: ReelStock): string {
  if (reel.deckle_mm || reel.deckle_inch) {
    return formatDeckleDisplay(Number(reel.deckle_mm) || 0, Number(reel.deckle_inch) || 0)
  }
  return reel.deckle_size || '—'
}

function remainingModeOf(reelId: string): 'weight' | 'dia' {
  return remainingMode[reelId] || 'weight'
}

function setRemainingMode(reelId: string, mode: 'weight' | 'dia') {
  remainingMode[reelId] = mode
}

function applyDiaToRemainingDraft(reel: ReelStock) {
  const dia = Number(remainingDiaDrafts[reel.id]) || 0
  if (dia <= 0) return
  try {
    const deckle = resolveDecklePair({
      deckle_mm: reel.deckle_mm,
      deckle_inch: reel.deckle_inch,
      deckle_size: reel.deckle_size,
    })
    remainingDrafts[reel.id] = estimateReelWeightKg({
      deckleMm: deckle.deckle_mm,
      diaMm: dia,
      gsm: reel.gsm,
      coreMm: REEL_CORE_DIA_MM,
    })
  } catch (err: any) {
    alert(err?.message || 'Dia se weight nahi nikla')
  }
}
const selectableFilteredReels = computed(() =>
  filteredReels.value.filter((r) => r.status === 'active' && (Number(r.current_weight) || 0) > 0),
)
const allSelectableChecked = computed(() => {
  const ids = selectableFilteredReels.value.map((r) => r.id)
  return ids.length > 0 && ids.every((id) => selectedReelIds.value.includes(id))
})
const selectedActiveReels = computed(() =>
  production.reels.filter((r) => selectedReelIds.value.includes(r.id) && r.status === 'active' && (Number(r.current_weight) || 0) > 0),
)
const consumedReelsForCleanup = computed(() => filterReelsForDeletion(production.reels, { consumedOnly: true }))
const reelsBeforeDateForCleanup = computed(() => {
  const before = reelCleanupForm.beforeDate.trim()
  if (!before) return [] as typeof production.reels
  return filterReelsForDeletion(production.reels, {
    beforeDate: before,
    consumedOnly: reelCleanupForm.consumedOnlyBeforeDate,
  })
})

watch(
  () => production.reels.map((r) => `${r.id}:${r.current_weight}`).join('|'),
  () => {
    for (const reel of production.reels) {
      if (reel.status === 'active') {
        remainingDrafts[reel.id] = Number(reel.current_weight) || 0
      } else {
        delete remainingDrafts[reel.id]
      }
    }
    selectedReelIds.value = selectedReelIds.value.filter((id) =>
      production.reels.some((r) => r.id === id && r.status === 'active' && !r.is_deleted),
    )
  },
  { immediate: true },
)
const balanceRows = computed(() => {
  const bal = productionBalance(production.movements, firmStore.activeFirmId, selectedJobId.value || undefined)
  return stockTypes.map((type) => ({ type, label: STOCK_LABELS[type], ...bal[type] }))
})
const consumableRows = computed(() => {
  return consumableTypes.map((type) => {
    const lot = consumableLotTotals(production.consumableLots, firmStore.activeFirmId, type)
    const bal = productionBalance(production.movements, firmStore.activeFirmId)[type]
    const qty = lot.packs > 0 ? lot.packs : Math.max(0, Number(bal.qty) || 0)
    const weight = lot.weight > 0 ? lot.weight : Math.max(0, Number(bal.weight) || 0)
    return { type, label: STOCK_LABELS[type], qty, weight, lotCount: lot.lots }
  })
})
const activeConsumableLots = computed(() =>
  production.consumableLots.filter((lot) => lot.status === 'active' && ((Number(lot.packs_remaining) || 0) > 0 || (Number(lot.weight_remaining) || 0) > 0)),
)
const inkColorOptions = computed(() => {
  const fromLots = production.consumableLots
    .filter((lot) => !lot.is_deleted && lot.stock_type === 'ink' && normalizeInkColor(lot.ink_color))
    .map((lot) => normalizeInkColor(lot.ink_color))
  return [...new Set([...INK_COLOR_SUGGESTIONS, ...fromLots])]
})
const manualReelDupInList = computed(() =>
  findDuplicateReelNosInList(manualReelLines.value.map((l) => l.reel_no)),
)
const manualReelDupInStock = computed(() =>
  findReelNosAlreadyInStock(
    manualReelLines.value.map((l) => l.reel_no),
    production.reels.map((r) => r.reel_no),
  ),
)
const recentConsumableMoves = computed(() => {
  return production.movements
    .filter((m) => consumableTypes.includes(m.stock_type as ConsumableStockType))
    .slice(0, 12)
})

function lotTypeLabel(lot: ConsumableLot) {
  if (lot.stock_type === 'ink' && lot.ink_color) return `${STOCK_LABELS.ink} · ${lot.ink_color}`
  return STOCK_LABELS[lot.stock_type]
}

function reelNoInputClass(reelNo: string) {
  const key = String(reelNo || '').trim().toLowerCase()
  if (!key) return 'pp-input font-mono !py-1'
  const listClash = manualReelDupInList.value.some((n) => n.trim().toLowerCase() === key)
  const stockClash = manualReelDupInStock.value.some((n) => n.trim().toLowerCase() === key)
  if (listClash || stockClash) return 'pp-input font-mono !py-1 border-red-400 bg-red-50'
  return 'pp-input font-mono !py-1'
}

function lotDraft(lot: ConsumableLot) {
  if (!lotConsumeDrafts[lot.id]) {
    lotConsumeDrafts[lot.id] = {
      packs: Number(lot.packs_remaining) || 0,
      weight: Number(lot.weight_remaining) || 0,
      remark: '',
    }
  }
  return lotConsumeDrafts[lot.id]
}
const recentReelMoves = computed(() => {
  return production.movements
    .filter((m) => m.stock_type === 'raw_reel')
    .slice(0, 12)
    .map((move) => {
      const reel = move.stock_ref_id
        ? production.reels.find((r) => r.id === move.stock_ref_id)
        : undefined
      return {
        ...move,
        reelNo: reel?.reel_no || '',
        forParty: (reel?.remark || '').trim(),
        consumeOn: move.source === 'consumption'
          ? (move.job_id ? jobLabel(move.job_id) : '') || extractReelUseFromMovementNotes(move.notes)
          : '',
      }
    })
})

/** Per-reel: kis pe consume hui (date · KG · party/job). */
const reelConsumeById = computed(() =>
  buildReelConsumptionLookup(
    production.movements,
    production.reels.map((r) => r.id),
    { jobLabel },
  ),
)

function reelConsumeInfo(reelId: string) {
  return reelConsumeById.value.get(reelId) || { short: '—', detail: '', count: 0 }
}

const reelInventory = computed(() => reelInventorySummary(production.reels, production.movements))
/** Zero-stock breakdown rows hidden unless toggled. */
const showBreakdownZeroStock = ref(false)
const reelBalanceReportRowsBase = computed(() => {
  const rows = reelInventory.value.breakdown
  if (showBreakdownZeroStock.value) return rows
  // Sirf active stock configs — zero / fully consumed configs hide
  return rows.filter((r) => r.stockStatus !== 'zero' && r.activeReels > 0)
})

type BreakdownSortKey =
  | 'paper_type'
  | 'gsm'
  | 'bf'
  | 'deckle'
  | 'color'
  | 'reels'
  | 'active'
  | 'opening'
  | 'available'
  | 'consumed'
  | 'status'

const breakdownSort = useTableSort<BreakdownSortKey>('paper_type', 'asc')
const STATUS_SORT_ORDER = { zero: 0, low: 1, ok: 2 } as const
const reelBalanceReportRows = breakdownSort.sortedFrom(reelBalanceReportRowsBase, {
  paper_type: (r) => r.paper_type,
  gsm: (r) => Number(r.gsm) || r.gsm,
  bf: (r) => Number(r.bf) || r.bf,
  deckle: (r) => r.deckle,
  color: (r) => r.color,
  reels: (r) => r.reels,
  active: (r) => r.activeReels,
  opening: (r) => r.openingWeight,
  available: (r) => r.currentWeight,
  consumed: (r) => r.consumedWeight,
  status: (r) => STATUS_SORT_ORDER[r.stockStatus] ?? 9,
})

function reelPdfFilterNote(): string {
  const bits: string[] = []
  if (reelFilters.q.trim()) bits.push(`Reel “${reelFilters.q.trim()}”`)
  if (reelFilters.paper_type) bits.push(`Type ${reelFilters.paper_type}`)
  if (reelFilters.gsm) bits.push(`GSM ${reelFilters.gsm}`)
  if (reelFilters.bf) bits.push(`BF ${reelFilters.bf}`)
  if (reelFilters.deckle) bits.push(`Deckle ${reelFilters.deckle}`)
  if (reelFilters.color) bits.push(`Color ${reelFilters.color}`)
  bits.push(reelFilters.showConsumed ? 'Active + Consumed' : 'Active only')
  return bits.length ? bits.join(', ') : 'All filters'
}

function downloadReelWisePdf() {
  const res = downloadReelWiseStockPdf({
    reels: filteredReels.value,
    firmName: firmStore.activeFirm?.name,
    filterNote: reelPdfFilterNote(),
  })
  alert(`PDF saved: ${res.file}\n${res.rows} reel row(s).`)
}

function downloadPhysicalVerificationPdf() {
  const res = downloadReelPhysicalVerificationPdf({
    reels: filteredReels.value,
    firmName: firmStore.activeFirm?.name,
    filterNote: `${reelPdfFilterNote()} · Physical verification`,
  })
  alert(`Physical verification PDF: ${res.file}\n${res.rows} reel(s) — har reel number + Found/Phys.KG columns.`)
}

function downloadReelDetailCsv() {
  const consumedMap = new Map<string, string>()
  for (const [id, info] of reelConsumeById.value) {
    consumedMap.set(id, info.short)
  }
  const res = downloadReelWiseCsv({
    reels: filteredReels.value,
    consumedOnByReelId: consumedMap,
  })
  alert(`CSV saved: ${res.file}\n${res.rows} reel row(s) with reel numbers.`)
}

function downloadAbstractPdf(rows?: ReelInventoryBreakdownRow[]) {
  const breakdown = rows || reelBalanceReportRows.value
  const inv = reelInventory.value
  const res = downloadReelAbstractStockPdf({
    breakdown,
    firmName: firmStore.activeFirm?.name,
    totals: {
      totalReels: inv.totalReels,
      availableKg: inv.currentWeight,
      consumedKg: inv.consumedWeight,
      lowStockReels: inv.lowStockReels,
      zeroStockReels: inv.zeroStockReels,
    },
  })
  alert(`PDF saved: ${res.file}\n${res.rows} config row(s).`)
}

function downloadLowStockPdf() {
  const inv = reelInventory.value
  // Full breakdown — zero rows included even if table hides them
  const res = downloadReelLowStockPdf({
    breakdown: inv.breakdown,
    firmName: firmStore.activeFirm?.name,
    totals: {
      totalReels: inv.totalReels,
      availableKg: inv.currentWeight,
      consumedKg: inv.consumedWeight,
      lowStockReels: inv.lowStockReels,
      zeroStockReels: inv.zeroStockReels,
    },
  })
  alert(`PDF saved: ${res.file}\n${res.rows} low/zero config row(s).`)
}

const BREAKDOWN_STATUS_META = {
  zero: { label: 'Zero stock', cls: 'bg-red-100 text-red-700' },
  low: { label: 'Low stock', cls: 'bg-amber-100 text-amber-700' },
  ok: { label: 'In stock', cls: 'bg-emerald-100 text-emerald-700' },
} as const

function breakdownRowCls(status: keyof typeof BREAKDOWN_STATUS_META) {
  return status === 'zero' ? 'bg-red-50' : status === 'low' ? 'bg-amber-50' : ''
}

function paperTypeCardCls(type: PaperType) {
  return type === 'DUPLEX' ? 'from-purple-600 to-violet-800' : 'from-amber-600 to-orange-800'
}
const reelConsumptionReportRows = computed(() => {
  const reelsById = new Map(production.reels.map((reel) => [reel.id, reel]))
  const rows = new Map<string, {
    key: string
    date: string
    jobId: string
    job: string
    reels: Set<string>
    entries: number
    usedWeight: number
  }>()

  for (const move of production.movements) {
    if (move.stock_type !== 'raw_reel' || (Number(move.weight_out) || 0) <= 0) continue
    if (!matchesReportFilters(move.date, move.job_id)) continue
    const jobId = move.job_id || ''
    const key = `${move.date}|${jobId}`
    if (!rows.has(key)) rows.set(key, { key, date: move.date, jobId, job: jobLabel(jobId), reels: new Set(), entries: 0, usedWeight: 0 })
    const out = rows.get(key)!
    const reelNo = move.stock_ref_id ? reelsById.get(move.stock_ref_id)?.reel_no : ''
    if (reelNo) out.reels.add(reelNo)
    out.entries += 1
    out.usedWeight += Number(move.weight_out) || 0
  }

  return [...rows.values()]
    .map((row) => ({ ...row, reelCount: row.reels.size }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.job.localeCompare(b.job))
})
const wasteReportRows = computed(() => {
  const rows = new Map<string, {
    key: string
    date: string
    jobId: string
    job: string
    inputWeight: number
    outputWeight: number
    wasteWeight: number
    wasteQty: number
  }>()

  for (const stage of production.stages) {
    if (!matchesReportFilters(stage.date, stage.job_id)) continue
    const key = `${stage.date}|${stage.job_id}`
    if (!rows.has(key)) rows.set(key, { key, date: stage.date, jobId: stage.job_id, job: jobLabel(stage.job_id), inputWeight: 0, outputWeight: 0, wasteWeight: 0, wasteQty: 0 })
    const out = rows.get(key)!
    out.inputWeight += Number(stage.input_weight) || 0
    out.outputWeight += Number(stage.output_weight) || 0
    out.wasteWeight += Number(stage.waste_weight) || 0
    out.wasteQty += Number(stage.waste_qty) || 0
  }

  return [...rows.values()]
    .map((row) => ({ ...row, wastePercent: wastePercent(row.wasteWeight, row.inputWeight, row.outputWeight) }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.job.localeCompare(b.job))
})

watch(() => firmStore.activeFirmId, () => {
  production.load()
  partyStore.load()
  itemStore.load()
})

watch(() => stageForm.stage, applyStageDefaults)
watch(() => route.path, (path) => {
  if (path === '/paper-reels') activeTab.value = 'reels'
  else if (path === '/production' && activeTab.value === 'reels') activeTab.value = 'daily'
})

function n2(v: number) {
  return (Number(v) || 0).toFixed(2)
}

function paperTypeOf(reel: Pick<ReelStock, 'paper_type'>) {
  return normalizePaperType(reel.paper_type)
}

function matchesReportFilters(date: string, jobId?: string) {
  if (reportFilters.from && date < reportFilters.from) return false
  if (reportFilters.to && date > reportFilters.to) return false
  if (reportFilters.job_id && jobId !== reportFilters.job_id) return false
  return true
}

function jobLabel(jobId?: string) {
  if (!jobId) return 'No job'
  const job = production.jobs.find((j) => j.id === jobId)
  return job ? `${job.job_no} - ${job.customer_name}` : 'Unknown job'
}

function wastePercent(wasteWeight: number, inputWeight: number, outputWeight: number) {
  const base = inputWeight > 0 ? inputWeight : outputWeight + wasteWeight
  return base > 0 ? (wasteWeight / base) * 100 : 0
}

function exportCsv(filename: string, headers: string[], rows: string[][]) {
  const csv = [headers.join(','), ...rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n')
  const blob = new Blob([csv], { type: 'text/csv' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
}

function exportProductionBalance() {
  const job = production.jobs.find((j) => j.id === selectedJobId.value)
  const suffix = job ? `_${job.job_no}` : ''
  exportCsv(`Production_Stock_Balance${suffix}.csv`,
    ['Stock Type', 'Qty', 'Weight KG', 'Waste Qty', 'Waste KG'],
    balanceRows.value.map((row) => [row.label, n2(row.qty), n2(row.weight), n2(row.wasteQty), n2(row.wasteWeight)]))
}

function applyStageDefaults() {
  const pair = stagePairs[stageForm.stage]
  stageForm.input_stock_type = pair.input
  stageForm.output_stock_type = pair.output
  if (stageForm.stage !== 'corrugation') stageForm.input_ref_id = ''
}

function selectCustomer() {
  const key = normalizePartyName(jobForm.customer_name)
  const match = partyStore.customers.find((p) => normalizePartyName(p.name) === key)
  jobForm.customer_id = match?.id || null
  if (match) jobForm.customer_name = match.name
}

function selectItem() {
  const key = jobForm.box_name.trim().toLowerCase()
  const match = itemStore.list.find((i) => i.name.trim().toLowerCase() === key)
  if (!match) return
  jobForm.item_id = match.id
  jobForm.box_name = match.name
  jobForm.box_size = match.size || jobForm.box_size
}

async function saveJob() {
  if (!jobForm.customer_name.trim()) return alert('Customer name required')
  if (!jobForm.job_no.trim()) return alert('Job no required')
  if (!jobForm.box_name.trim()) return alert('Box/item name required')
  await production.addJob({
    ...jobForm,
    customer_name: jobForm.customer_name.trim(),
    job_no: jobForm.job_no.trim(),
    box_name: jobForm.box_name.trim(),
    status: 'open',
  })
  selectedJobId.value = production.jobs[0]?.id || ''
  Object.assign(jobForm, {
    date: new Date().toISOString().slice(0, 10),
    customer_name: '',
    customer_id: null,
    job_no: '',
    item_id: null,
    box_name: '',
    box_size: '',
    target_qty: 0,
    notes: '',
  })
  activeTab.value = 'daily'
}

async function saveStage() {
  if (!stageForm.job_id) return alert('Job select karo')
  if (stageForm.output_qty <= 0 && stageForm.output_weight <= 0) return alert('Output quantity ya weight enter karo')
  if (stageForm.stage === 'corrugation' && !stageForm.input_ref_id) return alert('Corrugation ke liye reel select karo')
  if (stageForm.stage === 'corrugation' && stageForm.input_ref_id && stageForm.input_weight > 0) {
    const selectedReel = production.reels.find((reel) => reel.id === stageForm.input_ref_id)
    if (selectedReel && stageForm.input_weight > (Number(selectedReel.current_weight) || 0)) {
      return alert(`Selected reel ${selectedReel.reel_no} me sirf ${n2(selectedReel.current_weight)} KG available hai.`)
    }
    if (selectedReel) {
      const avail = Number(selectedReel.current_weight) || 0
      const used = stageForm.input_weight
      const remaining = Math.max(0, Math.round((avail - used) * 1000) / 1000)
      const ok = confirm(
        `Reel ${selectedReel.reel_no} se ${n2(used)} KG feed?\n\nAvailable ${n2(avail)} → Remaining ${n2(remaining)}${remaining <= 0 ? ' (Consumed)' : ''}`,
      )
      if (!ok) return
    }
  }
  try {
    await production.addStage({ ...stageForm })
  } catch (err: any) {
    alert(err?.message || 'Daily production entry save nahi ho payi.')
    return
  }
  Object.assign(stageForm, {
    date: new Date().toISOString().slice(0, 10),
    job_id: stageForm.job_id,
    stage: stageForm.stage,
    input_stock_type: stageForm.input_stock_type,
    input_ref_id: '',
    input_qty: 0,
    input_weight: 0,
    output_stock_type: stageForm.output_stock_type,
    output_qty: 0,
    output_weight: 0,
    waste_qty: 0,
    waste_weight: 0,
    notes: '',
  })
}

async function saveManualConsumable() {
  if (!consumableTypes.includes(manualConsumableForm.stock_type)) return alert('Consumable type select karo')
  if (manualConsumableForm.qty <= 0 && manualConsumableForm.weight <= 0) return alert('Bags / rolls ya weight enter karo')
  if (manualConsumableForm.stock_type === 'ink' && !normalizeInkColor(manualConsumableForm.ink_color)) {
    return alert('Ink color required hai')
  }
  try {
    await production.addManualConsumable({
      date: manualConsumableForm.date,
      stock_type: manualConsumableForm.stock_type,
      qty: manualConsumableForm.qty,
      weight: manualConsumableForm.weight,
      pack_size_kg: manualConsumableForm.pack_size_kg,
      ink_color: manualConsumableForm.stock_type === 'ink' ? manualConsumableForm.ink_color : undefined,
      notes: manualConsumableForm.notes,
      remark: manualConsumableForm.notes,
    })
  } catch (err: any) {
    return alert(err?.message || 'Consumable add nahi ho payi')
  }
  Object.assign(manualConsumableForm, {
    date: new Date().toISOString().slice(0, 10),
    stock_type: manualConsumableForm.stock_type,
    pack_size_kg: 25,
    qty: 0,
    weight: 0,
    ink_color: manualConsumableForm.stock_type === 'ink' ? manualConsumableForm.ink_color : '',
    notes: '',
  })
  alert('Consumable lot stock me add ho gaya.')
}

function selectConsumableForFeed(stockType: ConsumableStockType) {
  const row = consumableRows.value.find((r) => r.type === stockType)
  consumableFeedForm.stock_type = stockType
  consumableFeedForm.mode = 'partial'
  if (stockType === 'ink') {
    if (!consumableFeedForm.ink_color && inkColorOptions.value.length) {
      consumableFeedForm.ink_color = inkColorOptions.value[0]
    }
    const toned = consumableLotTotals(
      production.consumableLots,
      firmStore.activeFirmId,
      'ink',
      consumableFeedForm.ink_color || undefined,
    )
    consumableFeedForm.qty = toned.packs
    consumableFeedForm.weight = toned.weight
  } else {
    consumableFeedForm.ink_color = ''
    consumableFeedForm.qty = row ? Number(row.qty) || 0 : 0
    consumableFeedForm.weight = row ? Number(row.weight) || 0 : 0
  }
  activeTab.value = 'consumables'
}

async function saveConsumableFeed() {
  if (!consumableTypes.includes(consumableFeedForm.stock_type)) return alert('Consumable type select karo')
  if (consumableFeedForm.stock_type === 'ink' && !normalizeInkColor(consumableFeedForm.ink_color)) {
    return alert('Ink feed ke liye color select / enter karo')
  }
  const toned = consumableFeedForm.stock_type === 'ink'
    ? consumableLotTotals(
      production.consumableLots,
      firmStore.activeFirmId,
      'ink',
      consumableFeedForm.ink_color,
    )
    : null
  const row = consumableRows.value.find((r) => r.type === consumableFeedForm.stock_type)
  const available = toned
    ? { qty: toned.packs, weight: toned.weight }
    : { qty: Number(row?.qty) || 0, weight: Number(row?.weight) || 0 }
  let feed = { qty: 0, weight: 0 }
  try {
    feed = resolveConsumableFeed(consumableFeedForm.mode, available, {
      qty: consumableFeedForm.qty,
      weight: consumableFeedForm.weight,
    })
  } catch (err: any) {
    return alert(err?.message || 'Invalid feed')
  }
  const label = consumableFeedForm.stock_type === 'ink' && consumableFeedForm.ink_color
    ? `${STOCK_LABELS.ink} (${consumableFeedForm.ink_color})`
    : STOCK_LABELS[consumableFeedForm.stock_type]
  const ok = confirm(
    consumableFeedForm.mode === 'full'
      ? `${label} FULL consume?\n\nQty ${n2(available.qty)} → 0\nWeight ${n2(available.weight)} KG → 0`
      : `${label} se feed?\n\nQty ${n2(available.qty)} → ${n2(Math.max(0, available.qty - feed.qty))}\nWeight ${n2(available.weight)} → ${n2(Math.max(0, available.weight - feed.weight))} KG`,
  )
  if (!ok) return
  try {
    await production.feedConsumableStock({
      date: consumableFeedForm.date,
      stock_type: consumableFeedForm.stock_type,
      mode: consumableFeedForm.mode,
      qty: consumableFeedForm.qty,
      weight: consumableFeedForm.weight,
      ink_color: consumableFeedForm.stock_type === 'ink' ? consumableFeedForm.ink_color : undefined,
      notes: consumableFeedForm.notes,
      remark: consumableFeedForm.notes,
    })
  } catch (err: any) {
    return alert(err?.message || 'Consumable feed save nahi ho payi')
  }
  Object.assign(consumableFeedForm, {
    date: new Date().toISOString().slice(0, 10),
    stock_type: consumableFeedForm.stock_type,
    mode: 'partial' as const,
    qty: 0,
    weight: 0,
    ink_color: consumableFeedForm.ink_color,
    notes: '',
  })
}

function toggleSelectReel(reelId: string, checked: boolean) {
  if (checked) {
    if (!selectedReelIds.value.includes(reelId)) selectedReelIds.value = [...selectedReelIds.value, reelId]
  } else {
    selectedReelIds.value = selectedReelIds.value.filter((id) => id !== reelId)
  }
}

function toggleSelectAllFiltered(checked: boolean) {
  const ids = selectableFilteredReels.value.map((r) => r.id)
  if (checked) {
    selectedReelIds.value = Array.from(new Set([...selectedReelIds.value, ...ids]))
  } else {
    const drop = new Set(ids)
    selectedReelIds.value = selectedReelIds.value.filter((id) => !drop.has(id))
  }
}

function clearSelection(reelIds: string[]) {
  const drop = new Set(reelIds)
  selectedReelIds.value = selectedReelIds.value.filter((id) => !drop.has(id))
}

async function deleteOneReel(reel: ReelStock) {
  const linked = filterReelLinkedMovements(production.movements, [reel.id])
  const historyNote = linked.length
    ? `\n\nIs reel ki ${linked.length} stock movement(s) bhi soft-delete hongi (history remove).`
    : ''
  const ok = confirm(
    `Reel ${reel.reel_no} delete karein?\n\nPurchase bill safe rahega — sirf reel stock register + linked movements.\nStatus: ${reel.status}, current ${n2(reel.current_weight)} KG.${historyNote}`,
  )
  if (!ok) return
  try {
    const result = await production.deleteReel(reel.id)
    clearSelection([reel.id])
    alert(result.reelsDeleted
      ? `Reel deleted (${result.movementsDeleted} movements).`
      : 'Reel delete nahi hui.')
  } catch (err: any) {
    alert(err?.message || 'Reel delete nahi ho payi.')
  }
}

async function deleteAllConsumedReels() {
  const targets = consumedReelsForCleanup.value
  if (!targets.length) return alert('Koi consumed reel nahi mili.')
  const moveCount = filterReelLinkedMovements(production.movements, targets.map((r) => r.id)).length
  const ok = confirm(
    `Saari CONSUMED reels delete?\n\n${targets.length} reels + ${moveCount} linked movements soft-delete hongi.\nPurchase bills intact rahenge.\n\nYeh undo nahi hoga (sync ke baad remote pe bhi soft-deleted).`,
  )
  if (!ok) return
  try {
    const result = await production.deleteConsumedReels()
    clearSelection(result.reelIds)
    alert(`${result.reelsDeleted} consumed reels deleted (${result.movementsDeleted} movements).`)
  } catch (err: any) {
    alert(err?.message || 'Consumed reels delete nahi ho payin.')
  }
}

async function deleteReelsBeforeDateAction() {
  const before = reelCleanupForm.beforeDate.trim()
  if (!before) return alert('Before date select karo')
  const targets = reelsBeforeDateForCleanup.value
  if (!targets.length) {
    return alert(reelCleanupForm.consumedOnlyBeforeDate
      ? `Is date se pehle koi consumed reel nahi mili.`
      : `Is date se pehle koi reel nahi mili.`)
  }
  const moveCount = filterReelLinkedMovements(production.movements, targets.map((r) => r.id)).length
  const scope = reelCleanupForm.consumedOnlyBeforeDate ? 'consumed reels' : 'ALL reels (active included)'
  const ok = confirm(
    `Delete ${scope} created on/before ${before}?\n\n${targets.length} reels + ${moveCount} linked movements soft-delete hongi.\nPurchase bills intact.\n\nConfirm only if sure.`,
  )
  if (!ok) return
  try {
    const result = await production.deleteReelsBeforeDate(before, {
      consumedOnly: reelCleanupForm.consumedOnlyBeforeDate,
    })
    clearSelection(result.reelIds)
    alert(`${result.reelsDeleted} reels deleted (${result.movementsDeleted} movements).`)
  } catch (err: any) {
    alert(err?.message || 'Old reels delete nahi ho payin.')
  }
}

async function resetAllReelStockAction() {
  const total = production.reels.length
  if (!total) return alert('Koi reel stock nahi hai.')
  const typed = prompt(
    `SAARI reel stock soft-delete?\n\n${total} reels (active + consumed) + linked movements.\nPurchase bills / payroll / invoices SAFE.\n\nConfirm ke liye RESET type karein:`,
  )
  if (typed === null) return
  if (String(typed).trim().toUpperCase() !== 'RESET') {
    return alert('Cancel — RESET type nahi kiya.')
  }
  try {
    const result = await production.resetAllReelStock()
    selectedReelIds.value = []
    alert(`Reset done: ${result.reelsDeleted} reels, ${result.movementsDeleted} movements deleted.\nAb naya setup Add Reel se shuru karein.`)
  } catch (err: any) {
    alert(err?.message || 'Reset fail.')
  }
}

async function updateReelRemainingAction(reel: ReelStock) {
  if (reel.status !== 'active') return
  if (remainingModeOf(reel.id) === 'dia') {
    applyDiaToRemainingDraft(reel)
  }
  const current = Number(reel.current_weight) || 0
  const remaining = Number(remainingDrafts[reel.id])
  let used = 0
  try {
    ;({ used } = resolveRemainingWeightUpdate(current, remaining))
  } catch (err: any) {
    return alert(err?.message || 'Invalid remaining weight')
  }
  const remark = String(remainingRemarkDrafts[reel.id] || '').trim()
  const ok = confirm(
    remaining <= 0
      ? `Reel ${reel.reel_no} FULL consume?\n\n${n2(current)} KG → 0 (Consumed)${remark ? `\nRemark: ${remark}` : ''}`
      : `Reel ${reel.reel_no}: ${n2(current)} → ${n2(remaining)} KG?\n\nConsume ${n2(used)} KG${remark ? `\nRemark: ${remark}` : ''}`,
  )
  if (!ok) return
  try {
    const autoNote = `Remaining set to ${remaining} KG (was ${n2(current)})`
    await production.updateReelRemaining(
      reel.id,
      remaining,
      undefined,
      remark ? `${autoNote} · ${remark}` : autoNote,
    )
    remainingRemarkDrafts[reel.id] = ''
    if (remaining <= 0) clearSelection([reel.id])
  } catch (err: any) {
    alert(err?.message || 'Remaining update nahi hua.')
  }
}

async function fullConsumeSelectedAction() {
  const targets = selectedActiveReels.value
  if (!targets.length) return alert('Pehle active reels select karo (checkbox).')
  const total = targets.reduce((s, r) => s + (Number(r.current_weight) || 0), 0)
  const nos = targets.map((r) => r.reel_no).join(', ')
  const remark = consumeRemarkDraft.value.trim()
  const ok = confirm(
    `Full consume selected?\n\n${targets.length} reels: ${nos}\nTotal ${n2(total)} KG → 0 (Consumed)${remark ? `\nRemark: ${remark}` : ''}`,
  )
  if (!ok) return
  try {
    await production.fullConsumeSelected(targets.map((r) => r.id), undefined, remark || undefined)
    clearSelection(targets.map((r) => r.id))
    consumeRemarkDraft.value = ''
    alert(`${targets.length} reels full consumed.`)
  } catch (err: any) {
    alert(err?.message || 'Full consume fail.')
  }
}

async function consumeLotAction(lot: ConsumableLot, mode: 'full' | 'partial') {
  const draft = lotDraft(lot)
  try {
    await production.consumeLot({
      lot_id: lot.id,
      mode,
      packs: mode === 'full' ? undefined : draft.packs,
      weight: mode === 'full' ? undefined : draft.weight,
      remark: draft.remark,
    })
    delete lotConsumeDrafts[lot.id]
  } catch (err: any) {
    alert(err?.message || 'Lot consume fail')
  }
}

async function saveManualReel() {
  if (!manualReelForm.supplier_name.trim()) return alert('Paper mill required')
  if (!manualReelForm.gsm.trim()) return alert('GSM required')
  if (!manualReelForm.bf.trim()) return alert('BF required')
  const deckle = resolveDecklePair({
    deckle_mm: manualReelForm.deckle_mm,
    deckle_inch: manualReelForm.deckle_inch,
  })
  if (deckle.deckle_mm <= 0) return alert('Deckle (inch ya mm) enter karo')

  const lines = manualReelLines.value.map((l) => ({
    reel_no: l.reel_no.trim(),
    opening_weight: Number(l.opening_weight) || 0,
  }))
  if (!lines.length) return alert('Kam se kam 1 reel row chahiye')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].reel_no) return alert(`Row ${i + 1}: reel number required`)
    if (lines[i].opening_weight <= 0) return alert(`Row ${i + 1}: Opening KG enter karo`)
  }
  const dupList = findDuplicateReelNosInList(lines.map((l) => l.reel_no))
  if (dupList.length) {
    return alert(`Duplicate reel number in list: ${dupList.join(', ')}`)
  }
  const dupStock = findReelNosAlreadyInStock(
    lines.map((l) => l.reel_no),
    production.reels.map((r) => r.reel_no),
  )
  if (dupStock.length) {
    return alert(`Reel number already in stock: ${dupStock.join(', ')}`)
  }

  if (lines.length > 1) {
    const ok = confirm(
      `${lines.length} reels add karenge?\n\n`
      + `Mill: ${manualReelForm.supplier_name}\n`
      + `GSM ${manualReelForm.gsm} / BF ${manualReelForm.bf} / ${deckle.deckle_size}\n`
      + `Condition: ${manualReelForm.intake_condition}\n`
      + (Number(manualReelForm.rate) > 0 ? `Rate: ₹${n2(Number(manualReelForm.rate))}/KG\n` : '')
      + `\n`
      + lines.map((l) => `${l.reel_no}: ${l.opening_weight} KG`).join('\n'),
    )
    if (!ok) return
  }

  try {
    const created = await production.addManualReel({
      paper_type: manualReelForm.paper_type,
      supplier_name: manualReelForm.supplier_name.trim(),
      deckle_mm: deckle.deckle_mm,
      deckle_inch: deckle.deckle_inch,
      deckle_size: deckle.deckle_size,
      gsm: manualReelForm.gsm.trim(),
      bf: manualReelForm.bf.trim(),
      color: normalizeReelColor(manualReelForm.color),
      date: manualReelForm.date,
      rate: manualReelForm.rate,
      intake_condition: manualReelForm.intake_condition,
      remark: manualReelForm.remark.trim() || undefined,
      lines,
    })
    alert(created.length === 1
      ? 'Reel stock me add ho gaya.'
      : `${created.length} reels stock me add ho gaye.`)
  } catch (err: any) {
    alert(err?.message || 'Reel add nahi ho payi.')
    return
  }

  syncManualReelLines(1)
  manualReelLines.value = [{ reel_no: '', opening_weight: 0 }]
  manualReelForm.reel_count = 1
  manualReelForm.remark = ''
}

function closeJob(id: string) {
  if (confirm('Is job ko close karna hai?')) production.closeJob(id)
}

onMounted(async () => {
  await Promise.all([production.load(), partyStore.load(), itemStore.load()])
  selectedJobId.value = production.jobs[0]?.id || ''
  stageForm.job_id = openJobs.value[0]?.id || ''
  if (activeTab.value === 'reels') nextTick(bindReelHeaderOffsets)
})

onBeforeUnmount(() => {
  reelBarObservers.forEach((observer) => observer.disconnect())
})
</script>

<template>
  <div class="p-4 sm:p-6 mx-auto space-y-4" :class="activeTab === 'reels' ? 'max-w-none' : 'max-w-7xl'">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div>
        <h1 class="text-2xl font-bold tracking-tight">Production</h1>
        <p class="text-sm text-slate-500">Daily production, reel stock, waste, WIP aur finished box tracking</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button v-for="tab in tabItems" :key="tab.id" @click="activeTab = tab.id" class="pp-btn" :class="activeTab === tab.id ? 'pp-btn-primary' : 'pp-btn-ghost'">
          {{ tab.label }}
        </button>
      </div>
    </div>

    <div v-if="activeTab === 'jobs'" class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div class="pp-card p-6 space-y-4">
        <h2 class="font-semibold border-b pb-2">New Production Job</h2>
        <div>
          <label class="pp-label">Date</label>
          <input v-model="jobForm.date" type="date" class="pp-input" />
        </div>
        <div>
          <label class="pp-label">Customer *</label>
          <input v-model="jobForm.customer_name" @input="selectCustomer" list="production-customers" class="pp-input" placeholder="Customer name" />
          <datalist id="production-customers">
            <option v-for="p in partyStore.customers" :key="p.id" :value="p.name"></option>
          </datalist>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Job No *</label>
            <input v-model="jobForm.job_no" class="pp-input" placeholder="JOB-001" />
          </div>
          <div>
            <label class="pp-label">Target Boxes</label>
            <input v-model.number="jobForm.target_qty" type="number" class="pp-input text-right" />
          </div>
        </div>
        <div>
          <label class="pp-label">Box / Item *</label>
          <input v-model="jobForm.box_name" @input="selectItem" list="production-items" class="pp-input" placeholder="Box name" />
          <datalist id="production-items">
            <option v-for="it in itemStore.list" :key="it.id" :value="it.name"></option>
          </datalist>
        </div>
        <div>
          <label class="pp-label">Box Size</label>
          <input v-model="jobForm.box_size" class="pp-input" placeholder="L x W x H" />
        </div>
        <div>
          <label class="pp-label">Notes</label>
          <textarea v-model="jobForm.notes" class="pp-input min-h-[80px]"></textarea>
        </div>
        <button @click="saveJob" class="pp-btn pp-btn-primary w-full">Create Job</button>
      </div>

      <div class="lg:col-span-2 pp-card p-6">
        <h2 class="font-semibold border-b pb-2 mb-4">Production Jobs</h2>
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="text-xs uppercase text-slate-500 bg-slate-50">
              <tr>
                <th class="p-3 text-left">Date</th>
                <th class="p-3 text-left">Job</th>
                <th class="p-3 text-left">Customer</th>
                <th class="p-3 text-left">Box</th>
                <th class="p-3 text-right">Target</th>
                <th class="p-3 text-center">Status</th>
                <th class="p-3 text-center">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y">
              <tr v-for="job in production.jobs" :key="job.id">
                <td class="p-3">{{ job.date }}</td>
                <td class="p-3 font-mono">{{ job.job_no }}</td>
                <td class="p-3">{{ job.customer_name }}</td>
                <td class="p-3">{{ job.box_name }}</td>
                <td class="p-3 text-right font-mono">{{ job.target_qty }}</td>
                <td class="p-3 text-center"><span class="pp-badge bg-slate-100">{{ job.status }}</span></td>
                <td class="p-3 text-center">
                  <button v-if="job.status !== 'closed'" @click="closeJob(job.id)" class="pp-btn pp-btn-ghost px-2 py-1 text-xs">Close</button>
                </td>
              </tr>
              <tr v-if="production.jobs.length === 0">
                <td colspan="7" class="p-8 text-center text-slate-400">No production jobs yet.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'daily'" class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div class="lg:col-span-2 pp-card p-6 space-y-4">
        <h2 class="font-semibold border-b pb-2">Daily Production Entry</h2>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label class="pp-label">Date</label>
            <input v-model="stageForm.date" type="date" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Job *</label>
            <select v-model="stageForm.job_id" class="pp-input">
              <option value="">Select job</option>
              <option v-for="job in openJobs" :key="job.id" :value="job.id">{{ job.job_no }} - {{ job.customer_name }}</option>
            </select>
          </div>
          <div>
            <label class="pp-label">Stage</label>
            <select v-model="stageForm.stage" class="pp-input">
              <option v-for="stage in stages" :key="stage" :value="stage">{{ STAGE_LABELS[stage] }}</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 bg-slate-50 p-4 rounded-xl">
          <div>
            <label class="pp-label">Input Stock</label>
            <select v-model="stageForm.input_stock_type" class="pp-input">
              <option v-for="type in stockTypes" :key="type" :value="type">{{ STOCK_LABELS[type] }}</option>
            </select>
          </div>
          <div v-if="stageForm.input_stock_type === 'raw_reel'">
            <label class="pp-label">Input Reel</label>
            <select v-model="stageForm.input_ref_id" class="pp-input">
              <option value="">Select reel</option>
              <option v-for="reel in activeReels" :key="reel.id" :value="reel.id">{{ reel.reel_no }} - {{ reel.deckle_size }} / {{ reel.gsm }} GSM / {{ n2(reel.current_weight) }} KG</option>
            </select>
          </div>
          <div>
            <label class="pp-label">Input Qty</label>
            <input v-model.number="stageForm.input_qty" type="number" class="pp-input text-right" />
          </div>
          <div>
            <label class="pp-label">Input Weight KG</label>
            <input v-model.number="stageForm.input_weight" type="number" class="pp-input text-right" />
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label class="pp-label">Output Stock</label>
            <select v-model="stageForm.output_stock_type" class="pp-input">
              <option v-for="type in stockTypes" :key="type" :value="type">{{ STOCK_LABELS[type] }}</option>
            </select>
          </div>
          <div>
            <label class="pp-label">Output Qty / Boxes</label>
            <input v-model.number="stageForm.output_qty" type="number" class="pp-input text-right" />
          </div>
          <div>
            <label class="pp-label">Output Weight KG</label>
            <input v-model.number="stageForm.output_weight" type="number" class="pp-input text-right" />
          </div>
          <div>
            <label class="pp-label">Waste Qty</label>
            <input v-model.number="stageForm.waste_qty" type="number" class="pp-input text-right" />
          </div>
          <div>
            <label class="pp-label">Waste Weight KG</label>
            <input v-model.number="stageForm.waste_weight" type="number" class="pp-input text-right" />
          </div>
          <div>
            <label class="pp-label">Notes</label>
            <input v-model="stageForm.notes" class="pp-input" />
          </div>
        </div>
        <button @click="saveStage" class="pp-btn pp-btn-primary w-full">Save Daily Entry</button>
      </div>

      <div class="space-y-6">
        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Selected Job</h2>
          <div v-if="selectedJob" class="space-y-2 text-sm">
            <div class="font-semibold">{{ selectedJob.job_no }} - {{ selectedJob.customer_name }}</div>
            <div class="text-slate-500">{{ selectedJob.box_name }} {{ selectedJob.box_size }}</div>
            <div>Target: <span class="font-mono">{{ selectedJob.target_qty }}</span></div>
            <div>Status: <span class="pp-badge bg-blue-100 text-blue-800">{{ selectedJob.status }}</span></div>
          </div>
          <div v-else class="text-sm text-slate-400">No open job selected.</div>
        </div>
        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Latest Entries</h2>
          <div class="space-y-3 max-h-[360px] overflow-auto">
            <div v-for="entry in production.stages.slice(0, 8)" :key="entry.id" class="text-sm border rounded-lg p-3">
              <div class="flex justify-between gap-2">
                <span class="font-semibold">{{ STAGE_LABELS[entry.stage] }}</span>
                <span class="text-slate-500">{{ entry.date }}</span>
              </div>
              <div class="text-slate-500">Out: {{ entry.output_qty }} qty / {{ n2(entry.output_weight) }} KG</div>
              <div class="text-rose-600">Waste: {{ entry.waste_qty }} qty / {{ n2(entry.waste_weight) }} KG</div>
            </div>
            <div v-if="production.stages.length === 0" class="text-sm text-slate-400">No daily entries yet.</div>
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'reels'" class="space-y-3">
      <div class="space-y-4">
        <div>
          <h2 class="text-lg font-semibold text-navy">Paper Reel Inventory Summary</h2>
          <p class="text-xs text-slate-500">Firm-scoped totals from reel stock and movement ledger (Kraft / Duplex, GSM, BF, deckle, color).</p>
        </div>

        <div class="grid grid-cols-3 sm:grid-cols-4 xl:grid-cols-7 gap-2">
          <div class="pp-card p-2">
            <div class="text-[10px] font-semibold text-slate-500 uppercase">Total Reels</div>
            <div class="text-lg font-bold text-navy mt-1">{{ reelInventory.totalReels }}</div>
            <div class="text-xs text-slate-500 mt-1">{{ reelInventory.activeReels }} active</div>
          </div>
          <div class="pp-card p-2 border-l-4 border-emerald-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Available KG</div>
            <div class="text-lg font-bold text-emerald-700 mt-1 font-mono">{{ n2(reelInventory.currentWeight) }}</div>
          </div>
          <div class="pp-card p-2 border-l-4 border-slate-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Consumed KG</div>
            <div class="text-lg font-bold text-slate-700 mt-1 font-mono">{{ n2(reelInventory.consumedWeight) }}</div>
            <div class="text-xs text-slate-500 mt-1">Ledger out {{ n2(reelInventory.movementConsumed) }} KG</div>
          </div>
          <div class="pp-card p-2 border-l-4 border-blue-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Opening KG</div>
            <div class="text-lg font-bold text-blue-800 mt-1 font-mono">{{ n2(reelInventory.openingWeight) }}</div>
          </div>
          <div class="pp-card p-2 border-l-4 border-teal-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Avg Rate ₹/KG</div>
            <div class="text-lg font-bold text-teal-800 mt-1 font-mono">
              {{ reelInventory.averageRate == null ? '—' : n2(reelInventory.averageRate) }}
            </div>
            <div class="text-xs text-slate-500 mt-1">
              {{ reelInventory.ratedReels }} reel{{ reelInventory.ratedReels === 1 ? '' : 's' }} with rate
            </div>
          </div>
          <div class="pp-card p-2 border-l-4 border-amber-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Low Stock</div>
            <div class="text-lg font-bold text-amber-600 mt-1">{{ reelInventory.lowStockReels }}</div>
            <div class="text-xs text-slate-500 mt-1">reels &lt; {{ REEL_LOW_STOCK_KG }} KG or 15% left</div>
          </div>
          <div class="pp-card p-2 border-l-4 border-red-400">
            <div class="text-xs font-semibold text-slate-500 uppercase">Zero / Used</div>
            <div class="text-lg font-bold text-red-600 mt-1">{{ reelInventory.zeroStockReels + reelInventory.consumedReels }}</div>
            <div class="text-xs text-slate-500 mt-1">{{ reelInventory.consumedReels }} fully consumed</div>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div
            v-for="row in reelInventory.byPaperType"
            :key="row.paper_type"
            class="pp-card p-4 bg-gradient-to-br text-white"
            :class="paperTypeCardCls(row.paper_type)"
          >
            <div class="text-xs font-semibold uppercase opacity-90">{{ row.paper_type }}</div>
            <div class="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <span class="opacity-80">Reels</span>
              <span class="font-mono text-right font-semibold">{{ row.reels }} ({{ row.activeReels }} active)</span>
              <span class="opacity-80">Available KG</span>
              <span class="font-mono text-right font-semibold">{{ n2(row.currentWeight) }}</span>
              <span class="opacity-80">Consumed KG</span>
              <span class="font-mono text-right font-semibold">{{ n2(row.consumedWeight) }}</span>
              <span class="opacity-80">Opening KG</span>
              <span class="font-mono text-right">{{ n2(row.openingWeight) }}</span>
            </div>
          </div>
        </div>

        <section :style="{ '--reel-head-top': breakdownHeadTop + 'px' }">
          <div ref="breakdownBarEl" class="sticky top-0 z-40 bg-[#f0f4f8] py-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="font-semibold text-sm text-navy">Breakdown · GSM / BF / Deckle / Color</h3>
              <div class="flex flex-wrap items-center gap-2">
                <label class="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                  <input v-model="showBreakdownZeroStock" type="checkbox" class="h-3.5 w-3.5" />
                  Zero stock
                </label>
                <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="downloadAbstractPdf()">PDF</button>
                <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="downloadLowStockPdf()">Low PDF</button>
              </div>
            </div>
          </div>
          <div class="pp-card">
          <table class="w-full text-xs">
            <thead class="reel-colhead text-[10px] uppercase text-slate-500">
              <tr>
                <th class="p-2" :class="breakdownSort.thClass('paper_type')" @click="breakdownSort.toggle('paper_type')">Type{{ breakdownSort.indicator('paper_type') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('gsm')" @click="breakdownSort.toggle('gsm')">GSM{{ breakdownSort.indicator('gsm') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('bf')" @click="breakdownSort.toggle('bf')">BF{{ breakdownSort.indicator('bf') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('deckle')" @click="breakdownSort.toggle('deckle')">Deckle{{ breakdownSort.indicator('deckle') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('color')" @click="breakdownSort.toggle('color')">Color{{ breakdownSort.indicator('color') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('active', 'right')" @click="breakdownSort.toggle('active', 'desc')">Active qty{{ breakdownSort.indicator('active') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('available', 'right')" @click="breakdownSort.toggle('available', 'desc')">Available KG{{ breakdownSort.indicator('available') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('consumed', 'right')" @click="breakdownSort.toggle('consumed', 'desc')">Consumed KG{{ breakdownSort.indicator('consumed') }}</th>
                <th class="p-2" :class="breakdownSort.thClass('status', 'center')" @click="breakdownSort.toggle('status')">Status{{ breakdownSort.indicator('status') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y">
              <tr
                v-for="row in reelBalanceReportRows"
                :key="row.key"
                :class="breakdownRowCls(row.stockStatus)"
              >
                <td class="p-2">
                  <span class="pp-badge text-xs" :class="row.paper_type === 'DUPLEX' ? 'bg-purple-100 text-purple-800' : 'bg-amber-100 text-amber-800'">
                    {{ row.paper_type }}
                  </span>
                </td>
                <td class="p-2">{{ row.gsm }}</td>
                <td class="p-2">{{ row.bf }}</td>
                <td class="p-2">{{ row.deckle }}</td>
                <td class="p-2">{{ row.color }}</td>
                <td class="p-2 text-right font-mono font-bold text-emerald-700">{{ row.activeReels }}</td>
                <td class="p-2 text-right font-mono font-bold text-emerald-700">{{ n2(row.currentWeight) }}</td>
                <td class="p-2 text-right font-mono text-slate-600">{{ n2(row.consumedWeight) }}</td>
                <td class="p-2 text-center">
                  <span class="pp-badge text-xs" :class="BREAKDOWN_STATUS_META[row.stockStatus].cls">
                    {{ BREAKDOWN_STATUS_META[row.stockStatus].label }}
                  </span>
                </td>
              </tr>
              <tr v-if="reelBalanceReportRows.length === 0">
                <td colspan="9" class="p-6 text-center text-slate-400">
                  {{ showBreakdownZeroStock ? 'No paper reel stock yet.' : 'No active reel stock — tick Show zero stock for empty configs.' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        </section>
      </div>

      <div class="grid grid-cols-1 xl:grid-cols-3 gap-4">
      <section class="xl:col-span-2 pp-card p-3 min-w-0" :style="{ '--reel-head-top': stockHeadTop + 'px' }">
        <div ref="stockBarEl" class="sticky top-0 z-40 -mx-3 -mt-3 border-b border-slate-200 bg-white px-3 pb-2 pt-2">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="font-semibold text-navy">Paper Reel Stock</h2>
            <span class="text-xs text-slate-500">
              Active {{ selectableFilteredReels.length }} · Selected {{ selectedActiveReels.length }}
            </span>
            <button
              type="button"
              class="pp-btn pp-btn-primary ml-auto !py-1 !px-2 text-xs"
              :disabled="!selectedActiveReels.length"
              :class="{ 'opacity-50': !selectedActiveReels.length }"
              @click="fullConsumeSelectedAction"
            >
              Full consume ({{ selectedActiveReels.length }})
            </button>
            <a href="#add-reel" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs no-underline">Add Reel</a>
          </div>
          <div class="mt-2 grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-7 gap-2">
            <div>
              <label class="pp-label">Reel No</label>
              <input
                v-model="reelFilters.q"
                list="reelNoSearchList"
                type="search"
                class="pp-input !py-1 text-xs"
                placeholder="Search reel no…"
                autocomplete="off"
              />
              <datalist id="reelNoSearchList">
                <option v-for="no in reelFilterOptions.reel_no" :key="no" :value="no" />
              </datalist>
            </div>
            <div>
              <label class="pp-label">Type</label>
              <select v-model="reelFilters.paper_type" class="pp-input !py-1 text-xs">
                <option value="">All</option>
                <option v-for="type in paperTypes" :key="type" :value="type">{{ type }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">GSM</label>
              <select v-model="reelFilters.gsm" class="pp-input !py-1 text-xs">
                <option value="">All</option>
                <option v-for="gsm in reelFilterOptions.gsm" :key="gsm" :value="gsm">{{ gsm }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">BF</label>
              <select v-model="reelFilters.bf" class="pp-input !py-1 text-xs">
                <option value="">All</option>
                <option v-for="bf in reelFilterOptions.bf" :key="bf" :value="bf">{{ bf }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">Deckle</label>
              <select v-model="reelFilters.deckle" class="pp-input !py-1 text-xs">
                <option value="">All</option>
                <option v-for="deckle in reelFilterOptions.deckle" :key="deckle" :value="deckle">{{ deckle }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">Color</label>
              <select v-model="reelFilters.color" class="pp-input !py-1 text-xs">
                <option value="">All</option>
                <option v-for="color in reelFilterOptions.color" :key="color" :value="color">{{ color }}</option>
              </select>
            </div>
            <label class="inline-flex items-end gap-1.5 text-xs text-slate-600 cursor-pointer pb-1">
              <input v-model="reelFilters.showConsumed" type="checkbox" class="h-3.5 w-3.5" />
              Consumed
            </label>
          </div>
          <details class="mt-1">
            <summary class="cursor-pointer text-xs font-semibold text-slate-500">Files, remark, reset</summary>
            <div class="flex flex-wrap items-center gap-2 pt-2">
              <input
                v-model="consumeRemarkDraft"
                class="pp-input !py-1 !text-xs min-w-[10rem] flex-1"
                placeholder="Consume on — party / order / job"
              />
              <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="downloadPhysicalVerificationPdf">Verify PDF</button>
              <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="downloadReelDetailCsv">CSV</button>
              <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="downloadReelWisePdf">PDF</button>
              <RouterLink to="/purchases" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs no-underline">Purchase se</RouterLink>
              <button type="button" class="pp-btn pp-btn-danger !py-1 !px-2 text-xs" @click="resetAllReelStockAction">Reset stock</button>
            </div>
          </details>
          <p v-if="!selectableFilteredReels.length" class="mt-2 text-xs text-amber-800">
            Active reel nahi. Pehle Add Reel se stock daalo.
          </p>
        </div>
      <div>
        <table class="reel-stock-table w-full text-xs">
          <thead class="reel-colhead text-[10px] uppercase text-slate-500">
            <tr>
              <th class="pin-left text-center min-w-[2.5rem]">
                <input
                  type="checkbox"
                  class="h-3.5 w-3.5"
                  :checked="allSelectableChecked"
                  :disabled="!selectableFilteredReels.length"
                  title="Select all active reels in this list"
                  @change="toggleSelectAllFiltered(($event.target as HTMLInputElement).checked)"
                />
              </th>
              <th class="p-3" :class="reelSort.thClass('reel_no')" @click="reelSort.toggle('reel_no')">Reel No{{ reelSort.indicator('reel_no') }}</th>
              <th class="p-3" :class="reelSort.thClass('paper_type')" @click="reelSort.toggle('paper_type')">Type{{ reelSort.indicator('paper_type') }}</th>
              <th class="p-3" :class="reelSort.thClass('mill')" @click="reelSort.toggle('mill')">Mill{{ reelSort.indicator('mill') }}</th>
              <th class="p-3" :class="reelSort.thClass('deckle')" @click="reelSort.toggle('deckle')">Deckle{{ reelSort.indicator('deckle') }}</th>
              <th class="p-3" :class="reelSort.thClass('gsm')" @click="reelSort.toggle('gsm')">GSM{{ reelSort.indicator('gsm') }}</th>
              <th class="p-3" :class="reelSort.thClass('bf')" @click="reelSort.toggle('bf')">BF{{ reelSort.indicator('bf') }}</th>
              <th class="p-3" :class="reelSort.thClass('color')" @click="reelSort.toggle('color')">Color{{ reelSort.indicator('color') }}</th>
              <th class="p-3" :class="reelSort.thClass('rate', 'right')" @click="reelSort.toggle('rate', 'desc')" title="₹ per KG">Rate ₹/KG{{ reelSort.indicator('rate') }}</th>
              <th class="p-3" title="Add / Edit pe jo remark">For</th>
              <th class="p-3" title="Consume pe likha remark / job">On</th>
              <th class="p-3" :class="reelSort.thClass('opening', 'right')" @click="reelSort.toggle('opening', 'desc')">Opening KG{{ reelSort.indicator('opening') }}</th>
              <th class="p-3" :class="reelSort.thClass('current', 'right')" @click="reelSort.toggle('current', 'desc')">Qty left{{ reelSort.indicator('current') }}</th>
              <th class="p-3 text-right" title="Remaining KG or diameter">Left</th>
              <th class="p-3" :class="reelSort.thClass('status', 'center')" @click="reelSort.toggle('status')">Status{{ reelSort.indicator('status') }}</th>
              <th class="p-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody class="divide-y">
            <tr v-for="reel in filteredReels" :key="reel.id">
              <td class="p-3 text-center sticky left-0 z-10 bg-white">
                <input
                  v-if="reel.status === 'active' && reel.current_weight > 0"
                  type="checkbox"
                  class="h-4 w-4"
                  :checked="selectedReelIds.includes(reel.id)"
                  :title="`Select ${reel.reel_no}`"
                  @change="toggleSelectReel(reel.id, ($event.target as HTMLInputElement).checked)"
                />
                <span v-else class="text-[10px] text-slate-400">—</span>
              </td>
              <td class="p-3 font-mono">
                {{ reel.reel_no }}
                <span
                  v-if="reel.intake_condition === 'partial'"
                  class="ml-1 text-[9px] px-1 rounded bg-amber-100 text-amber-800"
                >partial</span>
              </td>
              <td class="p-3">
                <span class="pp-badge" :class="paperTypeOf(reel) === 'DUPLEX' ? 'bg-purple-100 text-purple-800' : 'bg-amber-100 text-amber-800'">
                  {{ paperTypeOf(reel) }}
                </span>
              </td>
              <td class="p-3">{{ reel.supplier_name }}</td>
              <td class="p-3 text-xs">{{ deckleLabel(reel) }}</td>
              <td class="p-3">{{ reel.gsm }}</td>
              <td class="p-3">{{ reel.bf }}</td>
              <td class="p-3">{{ normalizeReelColor(reel.color) }}</td>
              <td class="p-3 text-right font-mono" :class="(Number(reel.rate) || 0) > 0 ? 'text-slate-800' : 'text-slate-400'">
                {{ formatReelRate(reel.rate) }}
              </td>
              <td class="text-xs text-slate-700 max-w-[8rem]">
                <span class="block truncate" :title="reel.remark || ''">{{ reel.remark || '—' }}</span>
              </td>
              <td class="text-xs text-slate-600 max-w-[9rem]">
                <span
                  class="block truncate"
                  :title="reelConsumeInfo(reel.id).detail || reelConsumeInfo(reel.id).short"
                >{{ reelConsumeInfo(reel.id).short }}</span>
              </td>
              <td class="p-3 text-right font-mono">{{ n2(reel.opening_weight) }}</td>
              <td
                class="p-3 text-right font-mono"
                :class="reel.status === 'active' ? 'font-bold text-emerald-700' : 'text-slate-400'"
              >{{ n2(reel.current_weight) }}</td>
              <td class="p-3 text-right">
                <template v-if="reel.status === 'active' && reel.current_weight > 0">
                  <div class="inline-flex flex-col items-end gap-0.5">
                    <div class="flex gap-2 text-[10px]">
                      <label class="inline-flex items-center gap-0.5">
                        <input
                          type="radio"
                          :checked="remainingModeOf(reel.id) === 'weight'"
                          @change="setRemainingMode(reel.id, 'weight')"
                        />
                        KG
                      </label>
                      <label class="inline-flex items-center gap-0.5">
                        <input
                          type="radio"
                          :checked="remainingModeOf(reel.id) === 'dia'"
                          @change="setRemainingMode(reel.id, 'dia')"
                        />
                        Dia
                      </label>
                    </div>
                    <input
                      v-if="remainingModeOf(reel.id) === 'weight'"
                      type="number"
                      min="0"
                      step="0.001"
                      class="pp-input !w-16 !py-0.5 text-right font-mono text-[11px]"
                      :value="remainingDrafts[reel.id]"
                      @input="remainingDrafts[reel.id] = Number(($event.target as HTMLInputElement).value)"
                      @keydown.enter.prevent="updateReelRemainingAction(reel)"
                    />
                    <div v-else class="flex items-center gap-1">
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        class="pp-input !w-20 !py-1 text-right font-mono text-xs"
                        placeholder="mm"
                        :value="remainingDiaDrafts[reel.id] || ''"
                        @input="remainingDiaDrafts[reel.id] = Number(($event.target as HTMLInputElement).value)"
                        @change="applyDiaToRemainingDraft(reel)"
                      />
                      <span class="text-[10px] text-slate-500 font-mono">→{{ n2(remainingDrafts[reel.id] ?? 0) }}kg</span>
                    </div>
                  </div>
                </template>
                <span v-else class="font-mono text-slate-400">—</span>
              </td>
              <td class="p-3 text-center"><span class="pp-badge" :class="reel.status === 'active' ? 'bg-green-100 text-green-800' : 'bg-slate-100'">{{ reel.status }}</span></td>
              <td class="text-right">
                <div class="inline-flex items-center justify-end gap-1">
                  <input
                    v-if="reel.status === 'active' && reel.current_weight > 0"
                    v-model="remainingRemarkDrafts[reel.id]"
                    class="pp-input !py-0.5 !text-[11px] w-24"
                    placeholder="Remark"
                    title="Kis party / order / job pe use hui"
                  />
                  <button
                    type="button"
                    class="pp-btn pp-btn-ghost !py-0.5 !px-1.5 text-[11px]"
                    title="Galat specification correct karo"
                    @click="openEditReel(reel)"
                  >Edit</button>
                  <button
                    v-if="reel.status === 'active' && reel.current_weight > 0"
                    type="button"
                    class="pp-btn pp-btn-primary !py-0.5 !px-1.5 text-[11px]"
                    title="Remaining save"
                    @click="updateReelRemainingAction(reel)"
                  >Update</button>
                  <button
                    type="button"
                    class="pp-btn pp-btn-danger !py-0.5 !px-1.5 text-[11px]"
                    title="Delete reel"
                    @click="deleteOneReel(reel)"
                  >Del</button>
                </div>
              </td>
            </tr>
            <tr v-if="filteredReels.length === 0">
              <td colspan="16" class="p-8 text-center text-slate-500">
                <p class="font-semibold text-navy mb-1">Abhi list khali hai</p>
                <p class="text-sm">
                  Right side <b>Add Reel (stock)</b> se mill/GSM/BF/deckle set karke
                  Reel No + Opening KG rows add karo.
                  <b>For (party/order)</b> remark me party/item likho; consume pe
                  <b>Use remark</b> se dikhega kis pe use hui.
                </p>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      </section>

      <div class="space-y-6">
        <div class="pp-card p-6 space-y-3">
          <h2 class="font-semibold border-b pb-2">Delete old data</h2>
          <p class="text-xs text-slate-500">
            Sirf reel stock register + linked movements soft-delete. Purchase bills nahi chhedte.
          </p>
          <div class="rounded border border-slate-200 bg-slate-50 p-3 space-y-2">
            <div class="flex items-center justify-between gap-2 text-sm">
              <span>Consumed reels</span>
              <span class="font-mono text-slate-600">{{ consumedReelsForCleanup.length }}</span>
            </div>
            <button
              type="button"
              class="pp-btn pp-btn-danger w-full !py-1.5 text-xs"
              :disabled="!consumedReelsForCleanup.length"
              :class="{ 'opacity-50': !consumedReelsForCleanup.length }"
              @click="deleteAllConsumedReels"
            >
              Delete consumed reels
            </button>
          </div>
          <div class="rounded border border-slate-200 bg-slate-50 p-3 space-y-3">
            <div>
              <label class="pp-label">Delete reels before date</label>
              <input v-model="reelCleanupForm.beforeDate" type="date" class="pp-input" />
            </div>
            <label class="flex items-start gap-2 text-sm cursor-pointer">
              <input v-model="reelCleanupForm.consumedOnlyBeforeDate" type="checkbox" class="mt-0.5" />
              <span class="text-xs text-slate-600">Sirf consumed reels (active stock safe — recommended)</span>
            </label>
            <div class="flex items-center justify-between gap-2 text-sm">
              <span>Matching</span>
              <span class="font-mono text-slate-600">{{ reelsBeforeDateForCleanup.length }}</span>
            </div>
            <button
              type="button"
              class="pp-btn pp-btn-danger w-full !py-1.5 text-xs"
              :disabled="!reelsBeforeDateForCleanup.length"
              :class="{ 'opacity-50': !reelsBeforeDateForCleanup.length }"
              @click="deleteReelsBeforeDateAction"
            >
              Delete reels before date
            </button>
          </div>
        </div>

        <div id="add-reel" class="pp-card p-4 sm:p-6 space-y-3">
          <h2 class="sticky top-0 z-30 -mx-4 sm:-mx-6 -mt-4 sm:-mt-6 mb-1 border-b border-slate-200 bg-white px-4 sm:px-6 py-2 font-semibold">Add Reel</h2>
          <p class="text-xs text-slate-500">
            Upar mill/GSM/BF/color/deckle set karo → No. of reels → neeche har reel ka number + Opening KG.
          </p>

          <div class="grid grid-cols-2 gap-3">
            <div class="col-span-2">
              <label class="pp-label">Paper Mill *</label>
              <input
                v-model="manualReelForm.supplier_name"
                class="pp-input"
                list="reel-mill-options"
                placeholder="Search / type mill"
              />
              <datalist id="reel-mill-options">
                <option v-for="m in reelFilterOptions.mill" :key="m" :value="m" />
              </datalist>
            </div>
            <div>
              <label class="pp-label">BF *</label>
              <input v-model="manualReelForm.bf" class="pp-input" list="reel-bf-options" placeholder="e.g. 18" />
              <datalist id="reel-bf-options">
                <option v-for="v in reelFilterOptions.bf" :key="v" :value="v" />
              </datalist>
            </div>
            <div>
              <label class="pp-label">GSM *</label>
              <input v-model="manualReelForm.gsm" class="pp-input" list="reel-gsm-options" placeholder="e.g. 120" />
              <datalist id="reel-gsm-options">
                <option v-for="v in reelFilterOptions.gsm" :key="v" :value="v" />
              </datalist>
            </div>
            <div>
              <label class="pp-label">Color *</label>
              <input v-model="manualReelForm.color" class="pp-input" list="reel-color-options" />
              <datalist id="reel-color-options">
                <option v-for="c in colorOptions" :key="c" :value="c">{{ reelColorLabel(c) }}</option>
              </datalist>
            </div>
            <div>
              <label class="pp-label">Paper Type *</label>
              <select v-model="manualReelForm.paper_type" class="pp-input">
                <option v-for="type in paperTypes" :key="type" :value="type">{{ type }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">Deckle (inch)</label>
              <input
                type="number"
                min="0"
                step="0.001"
                class="pp-input text-right"
                :value="manualReelForm.deckle_inch || ''"
                @input="onDeckleInchInput(Number(($event.target as HTMLInputElement).value))"
              />
            </div>
            <div>
              <label class="pp-label">Deckle (mm) *</label>
              <input
                type="number"
                min="0"
                step="0.1"
                class="pp-input text-right"
                :value="manualReelForm.deckle_mm || ''"
                @input="onDeckleMmInput(Number(($event.target as HTMLInputElement).value))"
              />
            </div>
            <div class="col-span-2">
              <label class="pp-label">Condition *</label>
              <div class="flex gap-4 text-sm pt-1">
                <label class="inline-flex items-center gap-1.5">
                  <input v-model="manualReelForm.intake_condition" type="radio" value="fresh" />
                  Fresh
                </label>
                <label class="inline-flex items-center gap-1.5">
                  <input v-model="manualReelForm.intake_condition" type="radio" value="partial" />
                  Partial used
                </label>
              </div>
            </div>
            <div>
              <label class="pp-label">No. of reels *</label>
              <input
                v-model.number="manualReelForm.reel_count"
                type="number"
                min="1"
                max="50"
                step="1"
                class="pp-input text-right"
              />
            </div>
            <div>
              <label class="pp-label">Date</label>
              <input v-model="manualReelForm.date" type="date" class="pp-input" />
            </div>
            <div>
              <label class="pp-label">Rate ₹/KG</label>
              <input
                v-model.number="manualReelForm.rate"
                type="number"
                min="0"
                step="0.01"
                class="pp-input text-right font-mono"
                placeholder="Optional"
                title="Blank / 0 = rate nahi — average me count nahi hoga"
              />
            </div>
            <div class="col-span-2">
              <label class="pp-label">For party / order</label>
              <input
                v-model="manualReelForm.remark"
                class="pp-input"
                placeholder="Kis party / kis item ki reel — e.g. UK Paper · 3-ply"
              />
            </div>
          </div>

          <div class="border rounded-lg overflow-hidden">
            <table class="w-full text-sm">
              <thead class="bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th class="p-2 text-left w-10">#</th>
                  <th class="p-2 text-left">Reel No *</th>
                  <th class="p-2 text-right">Opening KG *</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, idx) in manualReelLines" :key="idx" class="border-t">
                  <td class="p-2 text-slate-400">{{ idx + 1 }}</td>
                  <td class="p-2">
                    <input v-model="row.reel_no" :class="reelNoInputClass(row.reel_no)" placeholder="e.g. R-101" />
                  </td>
                  <td class="p-2">
                    <input
                      v-model.number="row.opening_weight"
                      type="number"
                      min="0"
                      step="0.001"
                      class="pp-input text-right !py-1"
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="manualReelDupInList.length" class="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
            List me duplicate reel no: {{ manualReelDupInList.join(', ') }}
          </p>
          <p v-else-if="manualReelDupInStock.length" class="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
            Pehle se stock me hai: {{ manualReelDupInStock.join(', ') }}
          </p>
          <p v-else class="text-[11px] text-slate-400">Har reel number firm me unique hona chahiye (case-insensitive).</p>

          <button
            type="button"
            class="pp-btn pp-btn-primary w-full"
            :disabled="manualReelDupInList.length > 0 || manualReelDupInStock.length > 0"
            @click="saveManualReel"
          >
            Add {{ manualReelForm.reel_count }} reel{{ manualReelForm.reel_count > 1 ? 's' : '' }} to stock
          </button>
        </div>

        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Recent Reel Movements</h2>
          <div class="space-y-3 max-h-[360px] overflow-auto">
            <div v-for="move in recentReelMoves" :key="move.id" class="rounded-lg border p-3 text-sm">
              <div class="flex justify-between gap-2">
                <span class="font-semibold capitalize">{{ move.source }}</span>
                <span class="text-slate-500">{{ move.date }}</span>
              </div>
              <div v-if="move.reelNo" class="font-mono text-xs text-slate-700 mt-0.5">
                Reel {{ move.reelNo }}
                <span v-if="move.forParty" class="text-slate-500 font-sans"> · For: {{ move.forParty }}</span>
              </div>
              <div class="font-mono text-slate-700">
                In {{ n2(move.weight_in) }} KG / Out {{ n2(move.weight_out) }} KG
              </div>
              <div v-if="move.consumeOn" class="text-emerald-800 text-xs mt-0.5">
                Consumed on: {{ move.consumeOn }}
              </div>
              <div class="text-slate-500 text-xs mt-0.5">{{ move.notes }}</div>
            </div>
            <div v-if="recentReelMoves.length === 0" class="text-sm text-slate-400">No reel movements yet.</div>
          </div>
        </div>
      </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'consumables'" class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div class="space-y-6">
        <div class="pp-card p-6 space-y-3">
          <h2 class="font-semibold border-b pb-2">Add Lot (manual)</h2>
          <p class="text-xs text-slate-500">Gum / ink / stitching wire / strapping — pack size × bags. Numbering nahi chahiye.</p>
          <div>
            <label class="pp-label">Date</label>
            <input v-model="manualConsumableForm.date" type="date" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Consumable *</label>
            <select v-model="manualConsumableForm.stock_type" class="pp-input">
              <option v-for="type in consumableTypes" :key="type" :value="type">{{ STOCK_LABELS[type] }}</option>
            </select>
          </div>
          <div v-if="manualConsumableForm.stock_type === 'ink'">
            <label class="pp-label">Ink color *</label>
            <input
              v-model="manualConsumableForm.ink_color"
              class="pp-input"
              list="ink-color-suggestions"
              placeholder="Black / Cyan / Red…"
            />
            <datalist id="ink-color-suggestions">
              <option v-for="c in inkColorOptions" :key="c" :value="c" />
            </datalist>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="pp-label">Pack size (KG) *</label>
              <input v-model.number="manualConsumableForm.pack_size_kg" type="number" min="0" step="0.001" class="pp-input text-right" />
            </div>
            <div>
              <label class="pp-label">Total bags / rolls *</label>
              <input v-model.number="manualConsumableForm.qty" type="number" min="0" step="0.001" class="pp-input text-right" />
            </div>
            <div class="col-span-2">
              <label class="pp-label">Total weight KG</label>
              <input v-model.number="manualConsumableForm.weight" type="number" min="0" step="0.001" class="pp-input text-right" />
              <p class="text-[11px] text-slate-400 mt-0.5">Auto = pack × bags (override allowed)</p>
            </div>
          </div>
          <div>
            <label class="pp-label">Remark</label>
            <textarea v-model="manualConsumableForm.notes" class="pp-input min-h-[70px]" placeholder="Supplier / party / item note..."></textarea>
          </div>
          <button type="button" class="pp-btn pp-btn-primary w-full" @click="saveManualConsumable">Add lot to stock</button>
        </div>

        <div class="pp-card p-6 space-y-3">
          <h2 class="font-semibold border-b pb-2">Quick Feed (FIFO)</h2>
          <p class="text-xs text-slate-500">Type-wise feed — pehle oldest lots se cut. Remark party/job ke liye.</p>
          <div>
            <label class="pp-label">Date</label>
            <input v-model="consumableFeedForm.date" type="date" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Consumable *</label>
            <select v-model="consumableFeedForm.stock_type" class="pp-input">
              <option v-for="type in consumableTypes" :key="type" :value="type">{{ STOCK_LABELS[type] }}</option>
            </select>
          </div>
          <div v-if="consumableFeedForm.stock_type === 'ink'">
            <label class="pp-label">Ink color *</label>
            <input
              v-model="consumableFeedForm.ink_color"
              class="pp-input"
              list="ink-color-feed-suggestions"
              placeholder="Kaunsa color feed"
            />
            <datalist id="ink-color-feed-suggestions">
              <option v-for="c in inkColorOptions" :key="c" :value="c" />
            </datalist>
            <p class="text-[11px] text-slate-400 mt-0.5">FIFO sirf isi color ke lots se chalega.</p>
          </div>
          <div>
            <label class="pp-label">Feed mode *</label>
            <select v-model="consumableFeedForm.mode" class="pp-input">
              <option value="partial">Partial — bags / KG kam</option>
              <option value="full">Full consume — type zero</option>
            </select>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="pp-label">Bags / rolls</label>
              <input v-model.number="consumableFeedForm.qty" type="number" min="0" step="0.001" class="pp-input text-right" :disabled="consumableFeedForm.mode === 'full'" />
            </div>
            <div>
              <label class="pp-label">Weight KG</label>
              <input v-model.number="consumableFeedForm.weight" type="number" min="0" step="0.001" class="pp-input text-right" :disabled="consumableFeedForm.mode === 'full'" />
            </div>
          </div>
          <div>
            <label class="pp-label">Remark (kis kaam me)</label>
            <textarea v-model="consumableFeedForm.notes" class="pp-input min-h-[70px]" placeholder="Party / job / machine..."></textarea>
          </div>
          <button type="button" class="pp-btn pp-btn-primary w-full" @click="saveConsumableFeed">Confirm Feed</button>
        </div>
      </div>

      <div class="lg:col-span-2 space-y-6">
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div v-for="row in consumableRows" :key="row.type" class="pp-card p-4">
            <div class="flex items-start justify-between gap-2">
              <div class="text-sm font-semibold">{{ row.label }}</div>
              <button v-if="row.qty > 0 || row.weight > 0" type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="selectConsumableForFeed(row.type)">Feed</button>
            </div>
            <div class="mt-3 grid grid-cols-2 gap-2 text-sm">
              <span class="text-slate-500">Bags left</span>
              <span class="font-mono text-right">{{ n2(row.qty) }}</span>
              <span class="text-slate-500">Weight</span>
              <span class="font-mono text-right">{{ n2(row.weight) }} KG</span>
              <span class="text-slate-500">Lots</span>
              <span class="font-mono text-right">{{ row.lotCount }}</span>
            </div>
          </div>
        </div>

        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Active Lots</h2>
          <div class="overflow-x-auto">
            <table class="w-full text-sm min-w-[720px]">
              <thead class="text-xs uppercase text-slate-500 bg-slate-50">
                <tr>
                  <th class="p-3 text-left">Date</th>
                  <th class="p-3 text-left">Type</th>
                  <th class="p-3 text-left">Color</th>
                  <th class="p-3 text-right">Pack KG</th>
                  <th class="p-3 text-right">Bags</th>
                  <th class="p-3 text-right">KG left</th>
                  <th class="p-3 text-left">Remark</th>
                  <th class="p-3 text-right">Consume</th>
                </tr>
              </thead>
              <tbody class="divide-y">
                <tr v-for="lot in activeConsumableLots" :key="lot.id">
                  <td class="p-3 whitespace-nowrap">{{ lot.date }}</td>
                  <td class="p-3">{{ lotTypeLabel(lot) }}</td>
                  <td class="p-3">{{ lot.stock_type === 'ink' ? (lot.ink_color || '—') : '—' }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(lot.pack_size_kg) }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(lot.packs_remaining) }} / {{ n2(lot.packs_total) }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(lot.weight_remaining) }}</td>
                  <td class="p-3 text-xs text-slate-600 max-w-[12rem] truncate" :title="lot.remark || ''">{{ lot.remark || '—' }}</td>
                  <td class="p-3 text-right">
                    <div class="inline-flex flex-col items-end gap-1 min-w-[9rem]">
                      <input v-model.number="lotDraft(lot).packs" type="number" min="0" step="0.001" class="pp-input !py-1 !text-xs text-right w-full" placeholder="Bags" />
                      <input v-model.number="lotDraft(lot).weight" type="number" min="0" step="0.001" class="pp-input !py-1 !text-xs text-right w-full" placeholder="KG" />
                      <input v-model="lotDraft(lot).remark" class="pp-input !py-1 !text-xs w-full" placeholder="Use remark" />
                      <div class="flex gap-1">
                        <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="consumeLotAction(lot, 'partial')">Cut</button>
                        <button type="button" class="pp-btn pp-btn-primary !py-1 !px-2 text-xs" @click="consumeLotAction(lot, 'full')">Full</button>
                      </div>
                    </div>
                  </td>
                </tr>
                <tr v-if="activeConsumableLots.length === 0">
                  <td colspan="8" class="p-8 text-center text-slate-400">No active lots — left se add karo ya purchase confirm karo.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Recent Consumable Entries</h2>
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead class="text-xs uppercase text-slate-500 bg-slate-50">
                <tr>
                  <th class="p-3 text-left">Date</th>
                  <th class="p-3 text-left">Item</th>
                  <th class="p-3 text-left">Source</th>
                  <th class="p-3 text-right">In</th>
                  <th class="p-3 text-right">Out</th>
                  <th class="p-3 text-left">Notes / Remark</th>
                </tr>
              </thead>
              <tbody class="divide-y">
                <tr v-for="move in recentConsumableMoves" :key="move.id">
                  <td class="p-3">{{ move.date }}</td>
                  <td class="p-3">{{ STOCK_LABELS[move.stock_type] }}</td>
                  <td class="p-3">{{ move.source }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(move.qty_in || move.weight_in) }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(move.qty_out || move.weight_out) }}</td>
                  <td class="p-3 text-slate-500">{{ move.notes }}</td>
                </tr>
                <tr v-if="recentConsumableMoves.length === 0">
                  <td colspan="6" class="p-8 text-center text-slate-400">No consumable entries yet.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>

    <div v-else class="space-y-6">
      <div class="pp-card p-6">
        <div class="flex flex-col gap-4 border-b pb-4 mb-4 xl:flex-row xl:items-end xl:justify-between">
          <div>
            <h2 class="font-semibold">Production / Paper Reel Reports</h2>
            <p class="text-xs text-slate-500">Basic balances, consumption and waste percentage from saved entries.</p>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <div>
              <label class="pp-label">From</label>
              <input v-model="reportFilters.from" type="date" class="pp-input" />
            </div>
            <div>
              <label class="pp-label">To</label>
              <input v-model="reportFilters.to" type="date" class="pp-input" />
            </div>
            <div>
              <label class="pp-label">Job</label>
              <select v-model="reportFilters.job_id" class="pp-input sm:w-72">
                <option value="">All jobs</option>
                <option v-for="job in production.jobs" :key="job.id" :value="job.id">{{ job.job_no }} - {{ job.customer_name }}</option>
              </select>
            </div>
            <div>
              <label class="pp-label">Stock Balance</label>
              <select v-model="selectedJobId" class="pp-input sm:w-72">
                <option value="">All jobs</option>
                <option v-for="job in production.jobs" :key="job.id" :value="job.id">{{ job.job_no }} - {{ job.customer_name }}</option>
              </select>
            </div>
          </div>
        </div>
        <div class="flex justify-end mb-4">
          <button class="pp-btn pp-btn-primary !py-2 !text-xs" @click="exportProductionBalance">📥 Export Stock CSV</button>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          <div v-for="row in balanceRows" :key="row.type" class="border rounded-xl p-4 bg-white">
            <div class="font-semibold">{{ row.label }}</div>
            <div class="mt-3 grid grid-cols-2 gap-2 text-sm">
              <div class="text-slate-500">Qty</div>
              <div class="font-mono text-right">{{ n2(row.qty) }}</div>
              <div class="text-slate-500">Weight</div>
              <div class="font-mono text-right">{{ n2(row.weight) }} KG</div>
              <div class="text-rose-500">Waste Qty</div>
              <div class="font-mono text-right text-rose-600">{{ n2(row.wasteQty) }}</div>
              <div class="text-rose-500">Waste KG</div>
              <div class="font-mono text-right text-rose-600">{{ n2(row.wasteWeight) }}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="pp-card p-6">
        <div class="flex flex-wrap items-end justify-between gap-3 border-b pb-2 mb-4">
          <h2 class="font-semibold">Reel Balance by Type / GSM / BF / Deckle / Color</h2>
          <div class="flex flex-wrap items-center gap-3">
            <label class="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
              <input v-model="showBreakdownZeroStock" type="checkbox" class="h-3.5 w-3.5" />
              Show zero stock
            </label>
            <button type="button" class="pp-btn pp-btn-primary !py-1.5 !px-3 text-xs" title="Har reel number + Found/Phys.KG" @click="downloadPhysicalVerificationPdf">Physical verify PDF</button>
            <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !px-3 text-xs" title="CSV with every reel number" @click="downloadReelDetailCsv">CSV Reel detail</button>
            <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !px-3 text-xs" @click="downloadReelWisePdf">PDF Reel-wise</button>
            <button type="button" class="pp-btn pp-btn-primary !py-1.5 !px-3 text-xs" @click="downloadAbstractPdf()">PDF Abstract</button>
            <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !px-3 text-xs" @click="downloadLowStockPdf()">PDF Low/Zero</button>
          </div>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
          <div class="pp-card p-3 text-sm">
            <div class="text-slate-500">Total reels</div>
            <div class="font-bold text-navy text-lg">{{ reelInventory.totalReels }}</div>
          </div>
          <div class="pp-card p-3 text-sm">
            <div class="text-slate-500">Available KG</div>
            <div class="font-mono font-bold text-emerald-700 text-lg">{{ n2(reelInventory.currentWeight) }}</div>
          </div>
          <div class="pp-card p-3 text-sm">
            <div class="text-slate-500">Consumed KG</div>
            <div class="font-mono font-bold text-lg">{{ n2(reelInventory.consumedWeight) }}</div>
          </div>
          <div class="pp-card p-3 text-sm">
            <div class="text-slate-500">Movement out KG</div>
            <div class="font-mono font-bold text-lg">{{ n2(reelInventory.movementConsumed) }}</div>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-sm min-w-[960px]">
            <thead class="text-xs uppercase text-slate-500 bg-slate-50">
              <tr>
                <th class="p-3" :class="breakdownSort.thClass('paper_type')" @click="breakdownSort.toggle('paper_type')">Type{{ breakdownSort.indicator('paper_type') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('gsm')" @click="breakdownSort.toggle('gsm')">GSM{{ breakdownSort.indicator('gsm') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('bf')" @click="breakdownSort.toggle('bf')">BF{{ breakdownSort.indicator('bf') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('deckle')" @click="breakdownSort.toggle('deckle')">Deckle{{ breakdownSort.indicator('deckle') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('color')" @click="breakdownSort.toggle('color')">Color{{ breakdownSort.indicator('color') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('active', 'right')" @click="breakdownSort.toggle('active', 'desc')">Active qty{{ breakdownSort.indicator('active') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('opening', 'right')" @click="breakdownSort.toggle('opening', 'desc')">Opening KG{{ breakdownSort.indicator('opening') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('available', 'right')" @click="breakdownSort.toggle('available', 'desc')">Available KG{{ breakdownSort.indicator('available') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('consumed', 'right')" @click="breakdownSort.toggle('consumed', 'desc')">Consumed KG{{ breakdownSort.indicator('consumed') }}</th>
                <th class="p-3" :class="breakdownSort.thClass('status', 'center')" @click="breakdownSort.toggle('status')">Status{{ breakdownSort.indicator('status') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y">
              <tr v-for="row in reelBalanceReportRows" :key="row.key" :class="breakdownRowCls(row.stockStatus)">
                <td class="p-3">{{ row.paper_type }}</td>
                <td class="p-3">{{ row.gsm }}</td>
                <td class="p-3">{{ row.bf }}</td>
                <td class="p-3">{{ row.deckle }}</td>
                <td class="p-3">{{ row.color }}</td>
                <td class="p-3 text-right font-mono font-bold text-emerald-700">{{ row.activeReels }}</td>
                <td class="p-3 text-right font-mono">{{ n2(row.openingWeight) }}</td>
                <td class="p-3 text-right font-mono font-bold text-emerald-700">{{ n2(row.currentWeight) }}</td>
                <td class="p-3 text-right font-mono">{{ n2(row.consumedWeight) }}</td>
                <td class="p-3 text-center">
                  <span class="pp-badge text-xs" :class="BREAKDOWN_STATUS_META[row.stockStatus].cls">
                    {{ BREAKDOWN_STATUS_META[row.stockStatus].label }}
                  </span>
                </td>
              </tr>
              <tr v-if="reelBalanceReportRows.length === 0">
                <td colspan="10" class="p-8 text-center text-slate-400">
                  {{ showBreakdownZeroStock ? 'No paper reel stock yet.' : 'No active reel stock — tick Show zero stock for empty configs.' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Reel Consumption by Date / Job</h2>
          <div class="overflow-x-auto">
            <table class="w-full text-sm min-w-[620px]">
              <thead class="text-xs uppercase text-slate-500 bg-slate-50">
                <tr>
                  <th class="p-3 text-left">Date</th>
                  <th class="p-3 text-left">Job</th>
                  <th class="p-3 text-right">Entries</th>
                  <th class="p-3 text-right">Reels</th>
                  <th class="p-3 text-right">Used KG</th>
                </tr>
              </thead>
              <tbody class="divide-y">
                <tr v-for="row in reelConsumptionReportRows" :key="row.key">
                  <td class="p-3">{{ row.date }}</td>
                  <td class="p-3">{{ row.job }}</td>
                  <td class="p-3 text-right font-mono">{{ row.entries }}</td>
                  <td class="p-3 text-right font-mono">{{ row.reelCount }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(row.usedWeight) }}</td>
                </tr>
                <tr v-if="reelConsumptionReportRows.length === 0">
                  <td colspan="5" class="p-8 text-center text-slate-400">No reel consumption in this range.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="pp-card p-6">
          <h2 class="font-semibold border-b pb-2 mb-4">Waste % by Date / Job</h2>
          <div class="overflow-x-auto">
            <table class="w-full text-sm min-w-[720px]">
              <thead class="text-xs uppercase text-slate-500 bg-slate-50">
                <tr>
                  <th class="p-3 text-left">Date</th>
                  <th class="p-3 text-left">Job</th>
                  <th class="p-3 text-right">Input KG</th>
                  <th class="p-3 text-right">Output KG</th>
                  <th class="p-3 text-right">Waste KG</th>
                  <th class="p-3 text-right">Waste %</th>
                </tr>
              </thead>
              <tbody class="divide-y">
                <tr v-for="row in wasteReportRows" :key="row.key">
                  <td class="p-3">{{ row.date }}</td>
                  <td class="p-3">{{ row.job }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(row.inputWeight) }}</td>
                  <td class="p-3 text-right font-mono">{{ n2(row.outputWeight) }}</td>
                  <td class="p-3 text-right font-mono text-rose-600">{{ n2(row.wasteWeight) }}</td>
                  <td class="p-3 text-right font-mono font-semibold">{{ n2(row.wastePercent) }}%</td>
                </tr>
                <tr v-if="wasteReportRows.length === 0">
                  <td colspan="6" class="p-8 text-center text-slate-400">No production entries in this range.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div
    v-if="editingReelId"
    class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
    @click.self="closeEditReel"
  >
    <div class="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-semibold text-navy">Edit reel specification</h3>
        <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="closeEditReel">Close</button>
      </div>
      <p class="text-xs text-slate-500">GSM / BF / deckle / type / mill / reel no sahi karo. Stock KG change nahi hota — uske liye Remaining Update use karo.</p>
      <div class="grid grid-cols-2 gap-3">
        <div class="col-span-2">
          <label class="pp-label">Reel No *</label>
          <input v-model="editReelForm.reel_no" class="pp-input font-mono" />
        </div>
        <div class="col-span-2">
          <label class="pp-label">Paper Mill *</label>
          <input v-model="editReelForm.supplier_name" class="pp-input" list="reel-mill-options" />
        </div>
        <div>
          <label class="pp-label">Paper Type *</label>
          <select v-model="editReelForm.paper_type" class="pp-input">
            <option v-for="type in paperTypes" :key="type" :value="type">{{ type }}</option>
          </select>
        </div>
        <div>
          <label class="pp-label">Color *</label>
          <input v-model="editReelForm.color" class="pp-input" list="reel-color-options" />
        </div>
        <div>
          <label class="pp-label">GSM *</label>
          <input v-model="editReelForm.gsm" class="pp-input" list="reel-gsm-options" />
        </div>
        <div>
          <label class="pp-label">BF *</label>
          <input v-model="editReelForm.bf" class="pp-input" list="reel-bf-options" />
        </div>
        <div>
          <label class="pp-label">Deckle (inch)</label>
          <input
            type="number"
            min="0"
            step="0.001"
            class="pp-input text-right"
            :value="editReelForm.deckle_inch || ''"
            @input="onEditDeckleInchInput(Number(($event.target as HTMLInputElement).value))"
          />
        </div>
        <div>
          <label class="pp-label">Deckle (mm) *</label>
          <input
            type="number"
            min="0"
            step="0.1"
            class="pp-input text-right"
            :value="editReelForm.deckle_mm || ''"
            @input="onEditDeckleMmInput(Number(($event.target as HTMLInputElement).value))"
          />
        </div>
        <div class="col-span-2">
          <label class="pp-label">Condition</label>
          <div class="flex gap-4 text-sm pt-1">
            <label class="inline-flex items-center gap-1.5">
              <input v-model="editReelForm.intake_condition" type="radio" value="fresh" />
              Fresh
            </label>
            <label class="inline-flex items-center gap-1.5">
              <input v-model="editReelForm.intake_condition" type="radio" value="partial" />
              Partial used
            </label>
          </div>
        </div>
        <div>
          <label class="pp-label">Rate ₹/KG</label>
          <input
            v-model.number="editReelForm.rate"
            type="number"
            min="0"
            step="0.01"
            class="pp-input text-right font-mono"
            placeholder="0 = no rate"
          />
        </div>
        <div class="col-span-2">
          <label class="pp-label">For party / order</label>
          <input
            v-model="editReelForm.remark"
            class="pp-input"
            placeholder="e.g. UK Paper · 3-ply / Job note"
          />
        </div>
      </div>
      <div class="flex justify-end gap-2 pt-2 border-t">
        <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !px-3 text-xs" @click="closeEditReel">Cancel</button>
        <button type="button" class="pp-btn pp-btn-primary !py-1.5 !px-3 text-xs" @click="saveEditReel">Save specs</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.reel-colhead th {
  position: sticky;
  top: var(--reel-head-top, 0px);
  z-index: 30;
  background: #f8fafc;
  box-shadow: inset 0 -1px 0 #e2e8f0;
}
.reel-colhead th.pin-left {
  left: 0;
  z-index: 35;
}
.reel-stock-table th,
.reel-stock-table td {
  padding: 0.2rem 0.35rem !important;
  vertical-align: middle;
}
.reel-stock-table th {
  white-space: nowrap;
}
</style>
