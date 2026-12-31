<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import type { DayAttendance, PayrollLine, Staff, StaffPayType } from '@/types/models'
import {
  staffDutyHours,
  applyDayPresetPreservingHours,
  dayFromPreset,
  isStaffEmployedOnDay,
  isSunday,
  normalizeDayHours,
} from '@/services/payrollCalc'

const props = withDefaults(
  defineProps<{
    staff: Staff[]
    lines: PayrollLine[]
    year: number
    month: number
    dayCols: string[]
    editable: boolean
    /** Which pay group this feed is for (separate monthly vs daily wage UI). */
    payType: StaffPayType
    /** Unique prefix for input ids when two feeds are on one page. */
    inputIdPrefix?: string
    /** Show “clear date for all staff” controls (only once on the page). */
    showClearDayTools?: boolean
  }>(),
  {
    inputIdPrefix: undefined,
    showClearDayTools: false,
  },
)

const emit = defineEmits<{
  save: [staffId: string, dayHours: Record<string, DayAttendance>]
  clearDay: [day: string]
}>()

const clearDayPick = ref('')
const feedStaffId = ref('')
const rootEl = ref<HTMLElement | null>(null)
const inputRefs = new Map<string, HTMLInputElement>()
/** Skip lines→draft reload while Tab/Enter moves focus inside this feed. */
const keyboardNav = ref(false)

const idPrefix = computed(() => props.inputIdPrefix || `feed-${props.payType}-`)

type FeedRow = { duty: string; ot: string }

const draft = reactive<Record<string, FeedRow>>({})

const groupStaff = computed(() =>
  props.staff
    .filter((s) => s.pay_type === props.payType)
    .slice()
    .sort((a, b) =>
      String(a.employee_code || '').localeCompare(String(b.employee_code || ''))
      || a.name.localeCompare(b.name),
    ),
)

const feedStaff = computed(() => groupStaff.value.find((s) => s.id === feedStaffId.value))
const feedDayHours = computed(() => staffDutyHours(feedStaff.value))

const payTypeLabel = computed(() => (props.payType === 'monthly' ? 'Monthly salary' : 'Daily wage'))

function lineFor(staffId: string) {
  return props.lines.find((l) => l.staff_id === staffId)
}

function isOtOnlyDay(dayKey: string): boolean {
  if (isSunday(props.year, props.month, dayKey)) return true
  const line = feedStaffId.value ? lineFor(feedStaffId.value) : undefined
  const existing = line ? normalizeDayHours(line)[dayKey] : undefined
  return existing?.kind === 'holiday'
}

function loadDraft(staffId: string) {
  for (const key of Object.keys(draft)) delete draft[key]
  const line = lineFor(staffId)
  const hours = line ? normalizeDayHours(line) : {}
  for (const d of props.dayCols) {
    const day = hours[d]
    if (!day || day.duty_hours === null) {
      draft[d] = { duty: '', ot: '' }
    } else if (
      day.kind === 'absent'
      || (day.duty_hours === 0 && !day.off_paid && !(day.ot_hours > 0) && day.kind !== 'sunday' && day.kind !== 'holiday')
    ) {
      draft[d] = { duty: 'A', ot: '' }
    } else if (isOtOnlyDay(d) || day.kind === 'sunday' || day.kind === 'holiday') {
      draft[d] = {
        duty: day.duty_hours === 0 ? '0' : String(day.duty_hours),
        ot: day.ot_hours > 0 ? String(day.ot_hours) : '',
      }
    } else {
      draft[d] = {
        duty: String(day.duty_hours),
        ot: day.ot_hours > 0 ? String(day.ot_hours) : '',
      }
    }
  }
}

watch(
  groupStaff,
  (list) => {
    if (!list.length) {
      feedStaffId.value = ''
      return
    }
    if (!list.some((s) => s.id === feedStaffId.value)) {
      feedStaffId.value = list[0].id
    }
  },
  { immediate: true },
)

watch(
  feedStaffId,
  (id) => {
    if (id) loadDraft(id)
  },
  { immediate: true },
)

watch(
  () => props.dayCols.join(','),
  () => {
    if (feedStaffId.value) loadDraft(feedStaffId.value)
  },
)

/** External edits (grid / bulk) sync in; skip while this feed has keyboard focus. */
watch(
  () => props.lines,
  () => {
    if (!feedStaffId.value || keyboardNav.value) return
    const root = rootEl.value
    const active = document.activeElement
    if (root && active && root.contains(active)) return
    loadDraft(feedStaffId.value)
  },
  { deep: true },
)

function selectStaff(id: string) {
  feedStaffId.value = id
  nextTick(async () => {
    const first = props.dayCols.find((d) => employed(d))
    if (!first) return
    await focusCell(first, isOtOnlyDay(first) ? 'ot' : 'duty')
  })
}

function inputId(day: string, field: 'duty' | 'ot') {
  return `${idPrefix.value}${day}-${field}`
}

function refKey(day: string, field: 'duty' | 'ot') {
  return `${day}-${field}`
}

function setInputRef(day: string, field: 'duty' | 'ot', el: unknown) {
  const key = refKey(day, field)
  if (el instanceof HTMLInputElement) inputRefs.set(key, el)
  else inputRefs.delete(key)
}

async function focusCell(day: string, field: 'duty' | 'ot') {
  await nextTick()
  const el =
    inputRefs.get(refKey(day, field))
    ?? (document.getElementById(inputId(day, field)) as HTMLInputElement | null)
  if (!el || el.disabled) return
  el.focus()
  el.select()
}

async function withKeyboardNav(run: () => void | Promise<void>) {
  keyboardNav.value = true
  try {
    await run()
  } finally {
    await nextTick()
    keyboardNav.value = false
  }
}

function employed(day: string) {
  const staff = feedStaff.value
  if (!staff) return false
  return isStaffEmployedOnDay(staff, props.year, props.month, day)
}

function cellText(value: unknown): string {
  // type="number" v-model can store a number; empty field can be '' | null.
  if (value === '' || value === null || value === undefined) return ''
  return String(value).trim()
}

function buildDayAttendance(day: string): DayAttendance | null {
  const row = draft[day] || { duty: '', ot: '' }
  const dutyRaw = cellText(row.duty)
  const ot = Math.max(0, Number(cellText(row.ot)) || 0)
  const sunday = isSunday(props.year, props.month, day)
  const otOnly = isOtOnlyDay(day)

  // Sunday / Holiday: normal duty nahi — sirf OT (ya rest mark).
  if (otOnly) {
    if (dutyRaw === '' && ot === 0) return null
    if (ot === 0) return sunday ? { ...dayFromPreset('sunday') } : { ...dayFromPreset('holiday') }
    return {
      duty_hours: 0,
      off_paid: true,
      ot_hours: ot,
      kind: sunday ? 'sunday' : 'holiday',
    }
  }

  // Working day: "A" / "a" = Absent
  if (/^a$/i.test(dutyRaw)) {
    return { ...dayFromPreset('absent') }
  }

  if (dutyRaw === '') return null
  const cap = feedDayHours.value
  const typed = Math.max(0, Number(dutyRaw) || 0)
  const duty = Math.min(cap, typed)
  if (typed > cap && draft[day]) draft[day].duty = String(cap)
  if (duty === 0 && ot === 0) {
    return { duty_hours: 0, off_paid: false, ot_hours: 0, kind: 'absent' }
  }
  if (duty === 0 && ot > 0) {
    return {
      duty_hours: 0,
      off_paid: false,
      ot_hours: ot,
      kind: 'work',
    }
  }
  return {
    duty_hours: duty,
    off_paid: false,
    ot_hours: ot,
    kind: 'work',
  }
}

async function commitStaffHours() {
  if (!props.editable || !feedStaffId.value) return
  const line = lineFor(feedStaffId.value)
  const hours = line ? { ...normalizeDayHours(line) } : {}
  for (const d of props.dayCols) {
    if (!employed(d)) {
      delete hours[d]
      continue
    }
    const built = buildDayAttendance(d)
    if (!built) delete hours[d]
    else hours[d] = built
  }
  emit('save', feedStaffId.value, hours)
}

function nextEmployedDay(fromDay: string): string | null {
  const idx = props.dayCols.indexOf(fromDay)
  for (let i = idx + 1; i < props.dayCols.length; i++) {
    if (employed(props.dayCols[i])) return props.dayCols[i]
  }
  return null
}

function prevEmployedDay(fromDay: string): string | null {
  const idx = props.dayCols.indexOf(fromDay)
  for (let i = idx - 1; i >= 0; i--) {
    if (employed(props.dayCols[i])) return props.dayCols[i]
  }
  return null
}

async function focusDayField(day: string, prefer: 'duty' | 'ot' = 'duty') {
  if (prefer === 'duty' && isOtOnlyDay(day)) {
    await focusCell(day, 'ot')
    return
  }
  await focusCell(day, prefer)
}

async function onDutyKeydown(day: string, e: KeyboardEvent) {
  if (isOtOnlyDay(day)) return
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault()
    await withKeyboardNav(async () => {
      await commitStaffHours()
      await focusCell(day, 'ot')
    })
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    await withKeyboardNav(async () => {
      await commitStaffHours()
      await focusCell(day, 'ot')
    })
  }
}

async function onOtKeydown(day: string, e: KeyboardEvent) {
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault()
    await withKeyboardNav(async () => {
      await commitStaffHours()
      const next = nextEmployedDay(day)
      if (next) await focusDayField(next, 'duty')
      else {
        const list = groupStaff.value
        const i = list.findIndex((s) => s.id === feedStaffId.value)
        if (i >= 0 && i < list.length - 1) {
          selectStaff(list[i + 1].id)
        }
      }
    })
    return
  }
  if (e.key === 'Tab' && e.shiftKey) {
    e.preventDefault()
    await withKeyboardNav(async () => {
      if (!isOtOnlyDay(day)) await focusCell(day, 'duty')
      else {
        const prev = prevEmployedDay(day)
        if (prev) await focusCell(prev, 'ot')
      }
    })
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    await withKeyboardNav(async () => {
      await commitStaffHours()
      const next = nextEmployedDay(day)
      if (next) await focusDayField(next, 'duty')
    })
  }
}

async function onDutyKeydownShiftTab(day: string, e: KeyboardEvent) {
  if (e.key === 'Tab' && e.shiftKey) {
    e.preventDefault()
    await withKeyboardNav(async () => {
      const prev = prevEmployedDay(day)
      if (prev) await focusCell(prev, 'ot')
    })
  }
}

function quickFill(preset: 'full' | 'sunday' | 'holiday' | 'absent' | 'clear') {
  if (!props.editable || !feedStaff.value || !feedStaffId.value) return

  // Holiday / Sunday: merge into stored hours so already-fed duty/OT stay intact.
  if (preset === 'sunday' || preset === 'holiday') {
    const line = lineFor(feedStaffId.value)
    const hours = line ? { ...normalizeDayHours(line) } : {}
    for (const d of props.dayCols) {
      if (!employed(d)) continue
      if (preset === 'sunday' && !isSunday(props.year, props.month, d)) continue
      // Keep live draft values if user typed but not yet blurred.
      const draftDuty = cellText(draft[d]?.duty)
      const draftOt = cellText(draft[d]?.ot)
      const live: DayAttendance | undefined =
        draftDuty !== '' || draftOt !== ''
          ? {
              duty_hours: draftDuty === '' ? 0 : Math.max(0, Number(draftDuty) || 0),
              ot_hours: Math.max(0, Number(draftOt) || 0),
              off_paid: false,
              kind: 'work',
            }
          : hours[d]
      hours[d] = applyDayPresetPreservingHours(live, preset)
      const merged = hours[d]
      draft[d] = {
        duty: merged.duty_hours === null || merged.duty_hours === undefined ? '' : String(merged.duty_hours),
        ot: merged.ot_hours > 0 ? String(merged.ot_hours) : '',
      }
    }
    emit('save', feedStaffId.value, hours)
    return
  }

  for (const d of props.dayCols) {
    if (!employed(d)) continue
    if (preset === 'clear') {
      draft[d] = { duty: '', ot: '' }
      continue
    }
    if (isOtOnlyDay(d)) continue // Sunday/Holiday: normal duty fill nahi
    if (preset === 'full') {
      draft[d] = { duty: String(feedDayHours.value), ot: draft[d]?.ot || '' }
    } else if (preset === 'absent') {
      draft[d] = { duty: 'A', ot: '' }
    }
  }
  void commitStaffHours()
}

function clearAllStaffOnDay(day: string) {
  if (!props.editable || !day) return
  emit('clearDay', day)
}
</script>

<template>
  <div ref="rootEl" class="space-y-3">
    <p class="text-xs text-slate-600 bg-sky-50 border border-sky-200 rounded-lg px-3 py-2">
      <strong>{{ payTypeLabel }} — keyboard entry:</strong> Duty → Tab → OT → Tab = next day (auto-save).
      On a working day, <strong>A</strong> = Absent. On Sunday or a holiday, enter <strong>OT only</strong> (no normal duty).
      Blank = unmarked (0 pay). OT on Sunday or a holiday = rest pay + OT.
    </p>

    <div v-if="showClearDayTools && editable" class="pp-card p-3 flex flex-wrap items-end gap-2">
      <div class="min-w-[140px]">
        <label class="pp-label">Clear date — all staff</label>
        <select v-model="clearDayPick" class="pp-input">
          <option value="">Choose a day…</option>
          <option v-for="d in dayCols" :key="'clr-' + payType + d" :value="d">
            {{ Number(d) }}{{ isSunday(year, month, d) ? ' (Sun)' : '' }}
          </option>
        </select>
      </div>
      <button
        type="button"
        class="pp-btn pp-btn-ghost !py-2 text-rose-700 border-rose-200"
        :disabled="!clearDayPick"
        @click="clearAllStaffOnDay(clearDayPick); clearDayPick = ''"
      >
        ✕ Clear all staff that day
      </button>
    </div>

    <div v-if="!groupStaff.length" class="pp-card p-6 text-center text-slate-400">
      No {{ payTypeLabel.toLowerCase() }} staff this month.
    </div>

    <template v-else>
      <div class="flex flex-wrap gap-2">
        <button
          v-for="s in groupStaff"
          :key="s.id"
          type="button"
          class="pp-btn !py-1.5 !text-xs"
          :class="feedStaffId === s.id ? 'pp-btn-primary' : 'pp-btn-ghost'"
          @click="selectStaff(s.id)"
        >
          <span class="font-mono">{{ s.employee_code || '—' }}</span>
          · {{ s.name }}
        </button>
      </div>

      <div v-if="feedStaff && editable" class="flex flex-wrap gap-2">
        <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !text-xs" @click="quickFill('full')">All {{ feedDayHours }}h duty</button>
        <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !text-xs border-indigo-200 text-indigo-800" @click="quickFill('sunday')">Sundays paid off</button>
        <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !text-xs border-violet-200 text-violet-800" @click="quickFill('holiday')">Fill holiday (0+paid)</button>
        <button type="button" class="pp-btn pp-btn-ghost !py-1.5 !text-xs text-rose-700" @click="quickFill('clear')">Clear all</button>
      </div>

      <div v-if="feedStaff" class="pp-card overflow-hidden">
        <div class="px-3 py-2 border-b bg-slate-50 flex flex-wrap items-center gap-2 justify-between">
          <div class="font-semibold text-navy">
            <span class="font-mono text-sky-800">{{ feedStaff.employee_code || '—' }}</span>
            · {{ feedStaff.name }}
          </div>
          <div class="text-xs text-slate-500">
            {{ payTypeLabel }} · normal duty {{ feedDayHours }}h · Duty + OT
          </div>
        </div>

        <div class="overflow-x-auto max-h-[70vh]">
          <table class="w-full text-sm">
            <thead class="sticky top-0 bg-white z-10">
              <tr class="border-b text-xs text-slate-500">
                <th class="text-left px-3 py-2 w-20">Day</th>
                <th class="text-left px-3 py-2 w-28">Duty (h)</th>
                <th class="text-left px-3 py-2 w-28">OT (h)</th>
                <th class="text-left px-3 py-2">Note</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="d in dayCols"
                :key="d"
                class="border-b border-slate-100"
                :class="[
                  isSunday(year, month, d) ? 'bg-indigo-50/60' : '',
                  isOtOnlyDay(d) && !isSunday(year, month, d) ? 'bg-violet-50/60' : '',
                  !employed(d) ? 'bg-slate-100 opacity-60' : '',
                ]"
              >
                <td class="px-3 py-1.5 font-semibold tabular-nums">
                  <div class="flex items-center gap-1">
                    <span>{{ Number(d) }}</span>
                    <span v-if="isSunday(year, month, d)" class="text-[10px] text-indigo-700">Sun</span>
                    <span v-else-if="isOtOnlyDay(d)" class="text-[10px] text-violet-700">Hol</span>
                    <button
                      v-if="editable && showClearDayTools"
                      type="button"
                      class="text-[10px] text-rose-600 hover:underline ml-1"
                      title="Clear all staff this day"
                      @click="clearAllStaffOnDay(d)"
                    >
                      ✕all
                    </button>
                  </div>
                </td>
                <td class="px-2 py-1">
                  <input
                    v-if="employed(d) && editable && draft[d] && !isOtOnlyDay(d)"
                    :id="inputId(d, 'duty')"
                    :ref="(el) => setInputRef(d, 'duty', el)"
                    v-model="draft[d].duty"
                    type="text"
                    inputmode="text"
                    class="pp-input !py-1.5 !text-sm font-mono w-full"
                    placeholder="h / A"
                    :title="`Normal duty 0–${feedDayHours}. Enter extra hours in OT. A = Absent`"
                    @keydown="onDutyKeydown(d, $event); onDutyKeydownShiftTab(d, $event)"
                    @blur="commitStaffHours"
                  />
                  <span
                    v-else-if="employed(d) && isOtOnlyDay(d)"
                    class="text-xs font-semibold px-2"
                    :class="isSunday(year, month, d) ? 'text-indigo-700' : 'text-violet-700'"
                  >
                    off
                  </span>
                  <span v-else class="text-slate-400 px-2">{{ employed(d) ? (draft[d]?.duty || '—') : '—' }}</span>
                </td>
                <td class="px-2 py-1">
                  <input
                    v-if="employed(d) && editable && draft[d]"
                    :id="inputId(d, 'ot')"
                    :ref="(el) => setInputRef(d, 'ot', el)"
                    v-model="draft[d].ot"
                    type="text"
                    inputmode="decimal"
                    class="pp-input !py-1.5 !text-sm font-mono w-full"
                    :placeholder="isOtOnlyDay(d) ? 'OT only' : '0'"
                    @keydown="onOtKeydown(d, $event)"
                    @blur="commitStaffHours"
                  />
                  <span v-else class="text-slate-400 px-2">{{ employed(d) ? (draft[d]?.ot || '—') : '—' }}</span>
                </td>
                <td class="px-3 py-1.5 text-xs text-slate-500">
                  <template v-if="!employed(d)">Outside join/leave</template>
                  <template v-else-if="isOtOnlyDay(d) && cellText(draft[d]?.ot)">{{ isSunday(year, month, d) ? 'Sunday' : 'Holiday' }} + OT</template>
                  <template v-else-if="isOtOnlyDay(d) && cellText(draft[d]?.duty) === '0'">{{ isSunday(year, month, d) ? 'Sunday' : 'Holiday' }} rest</template>
                  <template v-else-if="isOtOnlyDay(d)">{{ isSunday(year, month, d) ? 'Sunday' : 'Holiday' }} — OT only</template>
                  <template v-else-if="/^a$/i.test(cellText(draft[d]?.duty))">Absent</template>
                  <template v-else-if="cellText(draft[d]?.duty) === ''">Unmarked</template>
                  <template v-else-if="Number(cellText(draft[d]?.duty)) > feedDayHours">{{ feedDayHours }}h is normal — extra goes to OT</template>
                  <template v-else-if="Number(cellText(draft[d]?.duty)) < feedDayHours">{{ feedDayHours - Number(cellText(draft[d]?.duty)) }}h off</template>
                  <template v-else>Full {{ feedDayHours }}h</template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>
