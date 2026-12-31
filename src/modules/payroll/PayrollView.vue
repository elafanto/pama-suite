<script setup lang="ts">
import { ref, computed, reactive, onMounted, watch } from 'vue'
import PpModal from '@/components/PpModal.vue'
import PayrollKeyboardAttendance from '@/modules/payroll/PayrollKeyboardAttendance.vue'
import { usePayrollStore, type NewStaff } from '@/stores/payroll'
import { useFirmStore } from '@/stores/firm'
import type { DayAttendance, PayrollPaymentMode, Staff, StaffAdvance, StaffPayType } from '@/types/models'
import type { AdvanceSortMode } from '@/services/payrollCalc'
import {
  MAX_STAFF,
  advanceAdjustedInLabel,
  advanceExceedsEarned,
  advanceOverEarnedAmount,
  calcOffDutyHours,
  currentPeriod,
  dayCellClass,
  dayCellLabel,
  applyDayPresetPreservingHours,
  collectHolidayDayKeys,
  dayFromPreset,
  daysInMonth,
  defaultAdvanceRangeForPeriod,
  deriveWageRates,
  emptyDay,
  formatPayrollMoney,
  advancePayrollPeriod,
  isStaffEmployedOnDay,
  isSunday,
  lineBalanceDue,
  lineHasRecordedPayment,
  monthExpectedDutyHours,
  monthWorkingDayCount,
  normalizeDayHours,
  normalizeSalaryHistory,
  periodCalendarDays,
  periodLabel,
  resolveRunAdvanceRange,
  sortAdvanceItems,
  staffSalaryForPeriod,
  staffDutyHours,
  lineDutyHours,
  sortStaffAdvances,
  sumDaySalaryExpense,
  sundayDayKeys,
} from '@/services/payrollCalc'
import { buildStaffLedger } from '@/services/staffLedger'
import { downloadPayrollPayslipsPdf, payrollPayTypeLabel, buildPayslipDayRows } from '@/services/payrollPdf'
import { useTableSort } from '@/composables/useTableSort'
import { pickBestPayrollRun } from '@/services/payrollRuns'
import {
  generateStaffHoursMessage,
  hasMarkedAttendance,
  openStaffHoursWhatsApp,
} from '@/services/payrollWhatsApp'

const store = usePayrollStore()
const firmStore = useFirmStore()

type Tab = 'staff' | 'attendance' | 'salary' | 'advance' | 'ledger' | 'payslip'
const tab = ref<Tab>('staff')
const period = ref(currentPeriod())

const showStaffModal = ref(false)
const editingStaffId = ref<string | null>(null)
const salaryEffectiveMonth = ref(currentPeriod())
const staffForm = reactive({
  name: '',
  phone: '',
  designation: '',
  pay_type: 'monthly' as StaffPayType,
  monthly_amount: 0,
  duty_hours_per_day: 8 as 8 | 12,
  bank: '',
  acno: '',
  ifsc: '',
  acname: '',
  is_active: true,
  joining_date: '',
  leaving_date: '',
})

const showSalaryIncrementModal = ref(false)
const incrementStaffId = ref('')
const incrementStaffName = ref('')
const incrementForm = reactive({
  effective_period: currentPeriod(),
  monthly_amount: 0,
  note: '',
})

const showAdvanceModal = ref(false)
const editingAdvanceId = ref<string | null>(null)
const advanceForm = reactive({
  staff_id: '',
  date: new Date().toISOString().slice(0, 10),
  payroll_period: currentPeriod(),
  amount: 0,
  mode: 'cash' as PayrollPaymentMode,
  narration: '',
  postVoucher: true,
})

watch(
  () => advanceForm.date,
  (date) => {
    if (!showAdvanceModal.value) return
    const suggested = advancePayrollPeriod({ date })
    if (suggested) advanceForm.payroll_period = suggested
  },
)

const showStaffPayModal = ref(false)
const staffPayStaffId = ref('')
const staffPayAmount = ref(0)

const ledgerStaffId = ref('')

const payslipStaffId = ref('')
const range = defaultAdvanceRangeForPeriod(currentPeriod())
const advanceFrom = ref(range.from)
const advanceTo = ref(range.to)
const resetAdvanceMonth = ref(currentPeriod())
const advanceSortMode = ref<AdvanceSortMode>('date')
const paymentMode = ref<PayrollPaymentMode>('transfer')
const paymentDate = ref(new Date().toISOString().slice(0, 10))

const showDayModal = ref(false)
const dayModalStaffId = ref('')
const dayModalDay = ref('')
const dayModalStaffName = ref('')
const dayForm = reactive<DayAttendance>(emptyDay())

const dayModalOffHours = computed(() => {
  if (dayForm.duty_hours === null) return 0
  return calcOffDutyHours(dayForm.duty_hours, dayModalDayHours.value)
})

const dayModalDayHours = computed(() => {
  const staff = periodStaff.value.find((s) => s.id === dayModalStaffId.value)
    || store.staffList.find((s) => s.id === dayModalStaffId.value)
  return staffDutyHours(staff)
})

/** Sunday / Holiday days: normal duty nahi — sirf OT. */
const dayModalOtOnly = computed(() => {
  const day = dayModalDay.value
  if (!day) return false
  if (isSunday(selYear.value, selMonth.value, day)) return true
  return dayForm.kind === 'holiday' || dayForm.kind === 'sunday'
})

const wagePreview = computed(() =>
  deriveWageRates(
    staffForm.monthly_amount,
    periodCalendarDays(period.value || currentPeriod()),
    staffDutyHours(staffForm),
  ),
)

async function saveKeyboardAttendance(staffId: string, dayHours: Record<string, DayAttendance>) {
  const res = await store.updateRunLine(period.value, staffId, { day_hours: dayHours })
  if (res && 'error' in res) alert(res.error)
}

const selYear = computed(() => Number(period.value.split('-')[0]) || new Date().getFullYear())
const selMonth = computed(() => Number(period.value.split('-')[1]) || 1)
const dim = computed(() => daysInMonth(selYear.value, selMonth.value))
const dayCols = computed(() => Array.from({ length: dim.value }, (_, i) => String(i + 1).padStart(2, '0')))

const currentRun = computed(() => {
  const matches = store.runs.filter((r) => r.period === period.value && !r.is_deleted)
  return matches.length ? pickBestPayrollRun(matches) : undefined
})

/** Staff eligible for the selected payroll month (excludes people who left earlier). */
const periodStaff = computed(() => store.staffForPeriod(period.value))
const periodStaffMonthly = computed(() => periodStaff.value.filter((s) => s.pay_type === 'monthly'))
const periodStaffDaily = computed(() => periodStaff.value.filter((s) => s.pay_type === 'daily_wage'))
const selectedBulkDays = ref<Set<string>>(new Set())
const attendanceEditMode = ref(false)
const showDayActionModal = ref(false)
const dayActionStaffId = ref('')
const dayActionDay = ref('')
const dayActionStaffName = ref('')

const sundaysThisMonth = computed(() => sundayDayKeys(selYear.value, selMonth.value))
const selectedBulkCount = computed(() => selectedBulkDays.value.size)

const daySalaryExpense = computed(() => {
  const map: Record<string, number> = {}
  for (const d of dayCols.value) {
    map[d] = sumDaySalaryExpense(d, periodStaff.value, currentRun.value?.lines)
  }
  return map
})

function fmtLeavingDate(date: string | undefined): string {
  if (!date) return ''
  const [y, m, d] = date.split('-').map(Number)
  if (!y || !m || !d) return date
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

const attendanceSalaryExpenseTotal = computed(() =>
  Object.values(daySalaryExpense.value).reduce((sum, n) => sum + n, 0),
)

function fmtDaySalaryExpense(amount: number): string {
  if (amount <= 0) return '·'
  return `₹${amount.toLocaleString('en-IN')}`
}

const tabs: { id: Tab; label: string; icon: string }[] = [
  { id: 'staff', label: 'Staff', icon: '👤' },
  { id: 'attendance', label: 'Attendance', icon: '📅' },
  { id: 'salary', label: 'Salary', icon: '💵' },
  { id: 'advance', label: 'Advance', icon: '💸' },
  { id: 'ledger', label: 'Ledger', icon: '📒' },
  { id: 'payslip', label: 'Payslip', icon: '📄' },
]

function blankStaff() {
  salaryEffectiveMonth.value = currentPeriod()
  Object.assign(staffForm, {
    name: '', phone: '', designation: '', pay_type: 'monthly' as StaffPayType,
    monthly_amount: 0, duty_hours_per_day: 8, bank: '', acno: '', ifsc: '', acname: '', is_active: true, joining_date: '', leaving_date: '',
  })
}

function staffSalaryHistory(s: Staff) {
  return [...normalizeSalaryHistory(s)].sort((a, b) => b.effective_period.localeCompare(a.effective_period))
}

function openSalaryIncrement(s: Staff) {
  incrementStaffId.value = s.id
  incrementStaffName.value = s.name
  incrementForm.effective_period = currentPeriod()
  incrementForm.monthly_amount = staffSalaryForPeriod(s, currentPeriod())
  incrementForm.note = ''
  showSalaryIncrementModal.value = true
}

async function saveSalaryIncrement() {
  if (!incrementStaffId.value) return
  const amount = Math.max(0, Number(incrementForm.monthly_amount) || 0)
  if (amount <= 0) return alert('Salary amount required')
  const res = await store.setStaffSalary(
    incrementStaffId.value,
    incrementForm.effective_period,
    amount,
    incrementForm.note.trim(),
  )
  if (res.error) return alert(res.error)
  showSalaryIncrementModal.value = false
}

function editingStaffRecord(): Staff | undefined {
  if (!editingStaffId.value) return undefined
  return store.staffList.find((s) => s.id === editingStaffId.value)
}

function openAddStaff() {
  if (store.staffList.length >= MAX_STAFF) {
    alert(`Maximum ${MAX_STAFF} staff allowed.`)
    return
  }
  editingStaffId.value = null
  blankStaff()
  showStaffModal.value = true
}

function openEditStaff(s: Staff) {
  editingStaffId.value = s.id
  salaryEffectiveMonth.value = currentPeriod()
  Object.assign(staffForm, {
    name: s.name, phone: s.phone, designation: s.designation, pay_type: s.pay_type,
    monthly_amount: staffSalaryForPeriod(s, currentPeriod()),
    duty_hours_per_day: staffDutyHours(s),
    bank: s.bank, acno: s.acno, ifsc: s.ifsc,
    acname: s.acname, is_active: s.is_active, joining_date: s.joining_date || '', leaving_date: s.leaving_date || '',
  })
  showStaffModal.value = true
}

async function saveStaff() {
  if (!staffForm.name.trim()) return alert('Name required')
  const joining_date = staffForm.joining_date || ''
  const leaving_date = staffForm.leaving_date || ''
  if (joining_date && leaving_date && leaving_date < joining_date) {
    return alert('Leaving date cannot be before the joining date.')
  }
  const monthly_amount = Math.max(0, Number(staffForm.monthly_amount) || 0)
  const payload: NewStaff = {
    name: staffForm.name.trim(),
    phone: staffForm.phone.trim(),
    designation: staffForm.designation.trim(),
    pay_type: staffForm.pay_type,
    monthly_amount,
    duty_hours_per_day: staffDutyHours(staffForm),
    bank: staffForm.bank.trim(),
    acno: staffForm.acno.trim(),
    ifsc: staffForm.ifsc.trim().toUpperCase(),
    acname: staffForm.acname.trim() || staffForm.name.trim(),
    joining_date,
    leaving_date,
    is_active: leaving_date ? false : staffForm.is_active,
  }
  if (editingStaffId.value) {
    const existing = editingStaffRecord()
    const { monthly_amount: _m, ...rest } = payload
    await store.updateStaff(editingStaffId.value, rest)
    const prevForMonth = existing
      ? staffSalaryForPeriod(existing, salaryEffectiveMonth.value)
      : monthly_amount
    if (monthly_amount !== prevForMonth) {
      const res = await store.setStaffSalary(
        editingStaffId.value,
        salaryEffectiveMonth.value,
        monthly_amount,
      )
      if (res.error) return alert(res.error)
    }
  } else {
    const res = await store.addStaff(payload)
    if ('error' in res) return alert(res.error)
  }
  showStaffModal.value = false
}

async function ensurePeriodRun() {
  await store.ensureRun(period.value)
}

function syncAdvanceRangeDefaults() {
  const next = defaultAdvanceRangeForPeriod(period.value)
  advanceFrom.value = next.from
  advanceTo.value = next.to
}

watch(period, () => {
  selectedBulkDays.value = new Set()
  attendanceEditMode.value = false
  resetAdvanceMonth.value = period.value
  syncAdvanceRangeDefaults()
  void ensurePeriodRun()
})

watch(currentRun, (run) => {
  if (!run) return
  const cfg = resolveRunAdvanceRange(run)
  advanceFrom.value = cfg.advanceFrom
  advanceTo.value = cfg.advanceTo
}, { immediate: true })
watch(tab, (t) => {
  if (t !== 'attendance') attendanceEditMode.value = false
  if (t === 'attendance' || t === 'salary') void ensurePeriodRun()
})

const canEditAttendance = computed(
  () => attendanceEditMode.value && currentRun.value?.status !== 'paid',
)

function startAttendanceEdit() {
  if (currentRun.value?.status === 'paid') return alert('Month paid — attendance locked.')
  // Enable edit immediately — do not block on ensureRun (hang/fail was locking everyone out).
  attendanceEditMode.value = true
  void ensurePeriodRun().catch((e: any) => {
    console.error(e)
    alert('Attendance run sync issue: ' + (e?.message || 'unknown error'))
  })
}

function stopAttendanceEdit() {
  attendanceEditMode.value = false
  selectedBulkDays.value = new Set()
  showDayActionModal.value = false
}

function toggleBulkDay(day: string) {
  if (!canEditAttendance.value) return
  const next = new Set(selectedBulkDays.value)
  if (next.has(day)) next.delete(day)
  else next.add(day)
  selectedBulkDays.value = next
}

function isBulkDaySelected(day: string) {
  return selectedBulkDays.value.has(day)
}

async function bulkPresentOneDay(day: string) {
  if (!canEditAttendance.value) return
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  if (!confirm(`Mark day ${Number(day)} as present for all staff? 8h staff = 8 hr, 12h staff = 12 hr.`)) return
  const res = await store.bulkMarkDays(period.value, [day], 'full')
  if (res && 'error' in res) alert(res.error)
}

async function bulkClearOneDay(day: string) {
  if (!canEditAttendance.value) return
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  if (!confirm(`Clear attendance for all staff on day ${Number(day)}?`)) return
  const res = await store.bulkClearDays(period.value, [day])
  if (res && 'error' in res) alert(res.error)
}

async function bulkMarkSelected(preset: 'full' | 'holiday' | 'sunday') {
  if (!canEditAttendance.value) return
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  const days = [...selectedBulkDays.value]
  if (!days.length) return alert('Select days above first (tap a date).')
  const label =
    preset === 'full'
      ? 'PRESENT for all (8h staff 8 hr, 12h staff 12 hr)'
      : preset === 'holiday'
        ? 'FACTORY HOLIDAY (existing duty and OT stay unchanged)'
        : 'WEEKLY OFF / Sunday (existing duty and OT stay unchanged)'
  if (!confirm(`${days.length} day(s) — apply ${label} for all staff?`)) return
  const res = await store.bulkMarkDays(period.value, days, preset)
  if (res && 'error' in res) alert(res.error)
}

async function bulkClearSelected() {
  if (!canEditAttendance.value) return
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  const days = [...selectedBulkDays.value]
  if (!days.length) return alert('Select days above first (tap a date).')
  if (!confirm(`${days.length} day(s) — clear attendance for all staff?`)) return
  const res = await store.bulkClearDays(period.value, days)
  if (res && 'error' in res) alert(res.error)
  selectedBulkDays.value = new Set()
}

async function bulkAllSundays() {
  if (!canEditAttendance.value) return
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  const days = sundaysThisMonth.value
  if (!days.length) return alert('This month has no Sundays.')
  if (!confirm(`Mark all ${days.length} Sundays as weekly off. Days that already have duty or OT will not change.`)) return
  const res = await store.bulkMarkDays(period.value, days, 'sunday')
  if (res && 'error' in res) alert(res.error)
}

function openDayActionMenu(staffId: string, day: string) {
  if (!canEditAttendance.value) return
  const staff = periodStaff.value.find((s) => s.id === staffId)
  if (staff && !isStaffEmployedOnDay(staff, selYear.value, selMonth.value, day)) {
    return alert('This staff member was not employed on this day. Check the joining and leaving dates.')
  }
  dayActionStaffId.value = staffId
  dayActionDay.value = day
  dayActionStaffName.value = staff?.name || ''
  showDayActionModal.value = true
}

async function applyStaffDayPreset(preset: 'full' | 'absent' | 'holiday' | 'sunday' | 'clear') {
  const staffId = dayActionStaffId.value
  const day = dayActionDay.value
  const staff = periodStaff.value.find((s) => s.id === staffId)
  if (staff && !isStaffEmployedOnDay(staff, selYear.value, selMonth.value, day) && preset !== 'clear') {
    return alert('Attendance cannot be marked before the joining date or after the leaving date.')
  }
  const line = lineFor(staffId)
  const hours = line ? { ...normalizeDayHours(line) } : {}

  if (preset === 'clear') {
    if (!confirm(`Clear day ${Number(day)} for ${dayActionStaffName.value}?`)) return
    delete hours[day]
  } else {
    const dayLen = monthDutyHours(staff)
    const labels: Record<string, string> = {
      full: `PRESENT (${dayLen} hr)`,
      absent: 'ABSENT',
      holiday: 'HOLIDAY (paid)',
      sunday: 'WEEKLY OFF (paid)',
    }
    if (!confirm(`${dayActionStaffName.value} — ${Number(day)} → ${labels[preset]}?`)) return
    hours[day] =
      preset === 'holiday' || preset === 'sunday'
        ? applyDayPresetPreservingHours(hours[day], preset)
        : { ...dayFromPreset(preset, dayLen) }
  }

  const res = await store.updateRunLine(period.value, staffId, { day_hours: hours })
  if (res && 'error' in res) alert(res.error)
  showDayActionModal.value = false
}

function openPartialFromActionMenu() {
  const staffId = dayActionStaffId.value
  const day = dayActionDay.value
  showDayActionModal.value = false
  openDayModal(staffId, day)
}

function lineFor(staffId: string) {
  return currentRun.value?.lines.find((l) => l.staff_id === staffId)
}

function monthDutyHours(staff: Staff | null | undefined): 8 | 12 {
  if (!staff) return lineDutyHours(null, null)
  return lineDutyHours(lineFor(staff.id), staff)
}

function dayFor(staffId: string, day: string): DayAttendance | undefined {
  const line = lineFor(staffId)
  if (!line) return undefined
  const hours = normalizeDayHours(line)
  return hours[day]
}

function openDayModal(staffId: string, day: string) {
  if (currentRun.value?.status === 'paid') return alert('Month already paid — attendance locked.')
  const staff = periodStaff.value.find((s) => s.id === staffId)
  const existing = dayFor(staffId, day)
  dayModalStaffId.value = staffId
  dayModalDay.value = day
  dayModalStaffName.value = staff?.name || ''
  Object.assign(dayForm, existing ? { ...existing } : emptyDay())
  showDayModal.value = true
}

function applyDayPreset(preset: 'full' | 'half' | 'absent' | 'leave') {
  Object.assign(dayForm, dayFromPreset(preset, dayModalDayHours.value))
}

async function saveDayModal() {
  const line = lineFor(dayModalStaffId.value)
  const hours = line ? { ...normalizeDayHours(line) } : {}
  const ot = Math.max(0, Number(dayForm.ot_hours) || 0)
  const dayKey = dayModalDay.value
  const sunday = isSunday(selYear.value, selMonth.value, dayKey)
  const otOnly = dayModalOtOnly.value

  if (otOnly) {
    hours[dayKey] = {
      duty_hours: 0,
      off_paid: true,
      ot_hours: ot,
      kind: sunday || dayForm.kind === 'sunday' ? 'sunday' : 'holiday',
    }
  } else {
    const dayLen = dayModalDayHours.value
    const duty =
      dayForm.duty_hours === null
        ? null
        : Math.min(dayLen, Math.max(0, Number(dayForm.duty_hours) || 0))
    hours[dayKey] = {
      duty_hours: duty,
      off_paid: dayForm.off_paid,
      ot_hours: ot,
      kind:
        duty === null
          ? undefined
          : duty === 0 && !dayForm.off_paid
            ? 'absent'
            : 'work',
    }
  }
  const res = await store.updateRunLine(period.value, dayModalStaffId.value, { day_hours: hours })
  if (res && 'error' in res) return alert(res.error)
  showDayModal.value = false
}

async function clearDayModal() {
  const line = lineFor(dayModalStaffId.value)
  const hours = line ? { ...normalizeDayHours(line) } : {}
  delete hours[dayModalDay.value]
  const res = await store.updateRunLine(period.value, dayModalStaffId.value, { day_hours: hours })
  if (res && 'error' in res) return alert(res.error)
  showDayModal.value = false
}

async function setOtherDeduction(staffId: string, amount: number) {
  if (currentRun.value?.status === 'paid') return
  await store.updateRunLine(period.value, staffId, { other_deduction: Math.max(0, amount) })
}

async function setGrantPaidOffs(staffId: string, grant: boolean) {
  if (currentRun.value?.status === 'paid') return
  const res = await store.updateRunLine(period.value, staffId, { grant_paid_offs: grant })
  if (res && 'error' in res) alert(res.error)
}

async function setGrantPaidOffsAll(grant: boolean) {
  if (currentRun.value?.status === 'paid') return alert('Month already paid.')
  const res = await store.setGrantPaidOffsBulk(period.value, grant)
  if (res && 'error' in res) alert(res.error)
}

function lineGrantsPaidOffs(line: { grant_paid_offs?: boolean }) {
  return line.grant_paid_offs !== false
}

/** Factory holidays marked on any staff — used for full-month expected duty. */
const factoryHolidayKeys = computed(() => {
  const lines = currentRun.value?.lines ?? []
  return collectHolidayDayKeys(lines.map((l) => normalizeDayHours(l)))
})

/** Full month working days × 8 after removing Sundays + holidays (join date ignored). */
const monthExpectedDuty = computed(() =>
  monthExpectedDutyHours(selYear.value, selMonth.value, factoryHolidayKeys.value),
)

const monthWorkingDays = computed(() =>
  monthWorkingDayCount(selYear.value, selMonth.value, factoryHolidayKeys.value),
)

function lineActualDuty(line: {
  actual_duty_hours?: number
  total_duty_hours?: number
  total_ot_hours?: number
}) {
  if (line.actual_duty_hours != null) return line.actual_duty_hours
  return (line.total_duty_hours ?? 0) + (line.total_ot_hours ?? 0)
}

function lineDutyDiff(line: { actual_duty_hours?: number; total_duty_hours?: number; expected_duty_hours?: number }) {
  const expected = line.expected_duty_hours ?? monthExpectedDuty.value
  return lineActualDuty(line) - expected
}

async function calculateSalary() {
  if (!advanceFrom.value || !advanceTo.value) return alert('Select both advance From and To dates.')
  if (advanceFrom.value > advanceTo.value) return alert('Advance From must be on or before To.')
  const res = await store.recalculateRun(period.value, {
    advanceFrom: advanceFrom.value,
    advanceTo: advanceTo.value,
  })
  if (res && 'error' in res) alert(res.error)
}

function staffHoursMessage(staffId: string): string | null {
  const staff = store.staffList.find((s) => s.id === staffId)
  const line = lineFor(staffId)
  if (!staff || !line) return null
  const firmName = firmStore.activeFirm?.name || 'PAMA'
  return generateStaffHoursMessage(firmName, staff, line, selYear.value, selMonth.value)
}

async function shareStaffHoursWhatsApp(staffId: string) {
  await ensurePeriodRun()
  const staff = store.staffList.find((s) => s.id === staffId)
  const line = lineFor(staffId)
  if (!staff || !line) return alert('Mark attendance first.')
  if (!hasMarkedAttendance(line)) return alert(`${staff.name}: no days are marked this month.`)
  const msg = staffHoursMessage(staffId)
  if (!msg) return
  if (!staff.phone?.trim()) {
    if (!confirm(`${staff.name} has no phone number. WhatsApp will open without a number. Continue?`)) return
  }
  openStaffHoursWhatsApp(staff.phone, msg)
}

async function shareAllStaffHoursWhatsApp() {
  await ensurePeriodRun()
  const eligible = periodStaff.value.filter((s) => hasMarkedAttendance(lineFor(s.id)))
  if (!eligible.length) return alert('No staff have attendance marked.')
  if (!confirm(`WhatsApp will open one by one for ${eligible.length} staff. Continue?`)) return
  for (const s of eligible) {
    if (!confirm(`Send WhatsApp to ${s.name}?`)) continue
    const msg = staffHoursMessage(s.id)
    if (!msg) continue
    openStaffHoursWhatsApp(s.phone, msg)
  }
}

async function paySalary() {
  if (!currentRun.value) return alert('Open attendance / salary for this month first.')
  if (currentRun.value.status === 'paid') return alert('Already paid.')
  if (!confirm(`Pay salary ${periodLabel(period.value)} — net ₹${currentRun.value.total_net.toLocaleString('en-IN')}?`)) return
  const res = await store.payRun(period.value, paymentMode.value, paymentDate.value)
  if ('error' in res) alert(res.error)
  else alert('Salary voucher posted to Accounting (5101).')
}

function openAdvance() {
  editingAdvanceId.value = null
  advanceForm.staff_id = periodStaff.value[0]?.id || ''
  advanceForm.date = new Date().toISOString().slice(0, 10)
  advanceForm.payroll_period = advancePayrollPeriod({ date: advanceForm.date }) || period.value
  advanceForm.amount = 0
  advanceForm.mode = 'cash'
  advanceForm.narration = ''
  advanceForm.postVoucher = true
  showAdvanceModal.value = true
}

function openEditAdvance(a: StaffAdvance) {
  if (a.applied_period) return alert('An adjusted advance cannot be edited.')
  editingAdvanceId.value = a.id
  advanceForm.staff_id = a.staff_id
  advanceForm.date = a.date
  advanceForm.payroll_period = a.payroll_period || advancePayrollPeriod(a) || period.value
  advanceForm.amount = a.amount
  advanceForm.mode = a.mode
  advanceForm.narration = a.narration
  advanceForm.postVoucher = false
  showAdvanceModal.value = true
}

async function saveAdvance() {
  if (!advanceForm.payroll_period || advanceForm.payroll_period.length < 7) {
    return alert('Select the adjustment month.')
  }
  const payload = {
    ...advanceForm,
    amount: Number(advanceForm.amount),
    payroll_period: advanceForm.payroll_period.slice(0, 7),
  }
  const res = editingAdvanceId.value
    ? await store.updateAdvance(editingAdvanceId.value, payload, advanceForm.postVoucher)
    : await store.recordAdvance(payload)
  if ('error' in res) return alert(res.error)
  showAdvanceModal.value = false
}

async function deleteAdvance(id: string) {
  if (!confirm('Delete this advance?')) return
  const res = await store.removeAdvance(id)
  if ('error' in res) return alert(res.error)
}

const cycleAdvances = computed(() => {
  if (!advanceFrom.value || !advanceTo.value) return []
  return store.advances.filter(
    (a) => a.date >= advanceFrom.value && a.date <= advanceTo.value,
  )
})

const sortedCycleAdvances = computed(() =>
  sortStaffAdvances(cycleAdvances.value, advanceSortMode.value),
)

type SalarySortKey =
  | 'staff_name'
  | 'duty'
  | 'off_unpaid'
  | 'ot'
  | 'paid_h'
  | 'earned'
  | 'adv'
  | 'other'
  | 'net'
  | 'paid'
  | 'balance'
const salarySort = useTableSort<SalarySortKey>('staff_name', 'asc')
const sortedSalaryLines = salarySort.sortedFrom(
  () => currentRun.value?.lines ?? [],
  {
    staff_name: (r) => r.staff_name,
    duty: (r) => r.total_duty_hours ?? 0,
    off_unpaid: (r) => r.total_off_unpaid_hours ?? 0,
    ot: (r) => r.total_ot_hours ?? 0,
    paid_h: (r) => r.total_paid_hours ?? 0,
    earned: (r) => r.earned,
    adv: (r) => r.advance_deduction,
    other: (r) => r.other_deduction,
    net: (r) => r.net_pay,
    paid: (r) => r.paid_amount || 0,
    balance: (r) => lineBalanceDue(r),
  },
)

type AdvanceColSortKey = 'date' | 'staff_name' | 'amount' | 'mode' | 'status' | 'narration'
const advanceColSort = useTableSort<AdvanceColSortKey>('date', 'desc')
const sortedAdvancesTable = advanceColSort.sortedFrom(sortedCycleAdvances, {
  date: (r) => r.date,
  staff_name: (r) => r.staff_name,
  amount: (r) => r.amount,
  mode: (r) => r.mode,
  status: (r) => (r.applied_period ? `adjusted:${r.applied_period}` : 'pending'),
  narration: (r) => r.narration || '',
})

const adjustedAdvancesForMonth = computed(() =>
  store.advances.filter((a) => a.applied_period === resetAdvanceMonth.value),
)

async function resetAdvanceAdjustments() {
  const count = adjustedAdvancesForMonth.value.length
  const run = store.runs.find((r) => r.period === resetAdvanceMonth.value && !r.is_deleted)
  const msg = count
    ? `Reset ${count} adjusted advances for ${periodLabel(resetAdvanceMonth.value)}? You will need to calculate again.`
    : `Remove the advance adjustment from ${periodLabel(resetAdvanceMonth.value)} salary? You will need to calculate again.`
  if (run?.status === 'partial' && !confirm(`${msg}\n\nNote: some staff already have a partial payment.`)) return
  else if (!confirm(msg)) return
  const res = await store.resetAdvanceAdjustments(resetAdvanceMonth.value)
  if (res && 'error' in res) alert(res.error)
  else alert(`Reset complete — ${'count' in res ? res.count : 0} advances are pending again.`)
}

function openStaffPay(lineStaffId: string, balance: number) {
  staffPayStaffId.value = lineStaffId
  staffPayAmount.value = balance
  showStaffPayModal.value = true
}

async function confirmStaffPay() {
  const res = await store.payStaffLine(
    period.value,
    staffPayStaffId.value,
    Number(staffPayAmount.value),
    paymentMode.value,
    paymentDate.value,
  )
  if ('error' in res) return alert(res.error)
  showStaffPayModal.value = false
}

async function unlockStaffPay(staffId: string, staffName: string) {
  if (!confirm(`Unlock payment for ${staffName}?\nYou can edit attendance and salary again, then record payment.`)) return
  const res = await store.unlockStaffPay(period.value, staffId)
  if (res && 'error' in res) alert(res.error)
}

const staffLedger = computed(() => {
  if (!ledgerStaffId.value) return null
  return buildStaffLedger(ledgerStaffId.value, store.advances, store.runs)
})

function printPayslip() {
  window.print()
}

function downloadStaffPayslipPdf(staffId: string) {
  const line = currentRun.value?.lines?.find((l) => l.staff_id === staffId)
  if (!line) return alert('No salary data for this staff member.')
  downloadPayrollPayslipsPdf(
    [line],
    period.value,
    firmStore.activeFirm,
    `Payslip_Daywise_${line.staff_name}_${period.value}.pdf`,
    { from: advanceFrom.value, to: advanceTo.value },
    advanceSortMode.value,
  )
}

function downloadCurrentPayslipPdf() {
  if (!payslipLine.value) return
  downloadStaffPayslipPdf(payslipLine.value.staff_id)
}

function downloadAllPayslipsPdf() {
  if (!currentRun.value?.lines?.length) return alert('No payslip data for this month.')
  downloadPayrollPayslipsPdf(
    currentRun.value.lines,
    period.value,
    firmStore.activeFirm,
    `Payslips_Daywise_${period.value}_all.pdf`,
    { from: advanceFrom.value, to: advanceTo.value },
    advanceSortMode.value,
  )
}

const payslipLine = computed(() => {
  if (!payslipStaffId.value || !currentRun.value) return null
  return currentRun.value.lines.find((l) => l.staff_id === payslipStaffId.value) || null
})

const payslipAdvanceItems = computed(() => {
  if (!payslipLine.value?.advance_items?.length) return []
  return sortAdvanceItems(payslipLine.value.advance_items, advanceSortMode.value)
})

const payslipDayRows = computed(() => {
  if (!payslipLine.value) return []
  return buildPayslipDayRows(payslipLine.value, selYear.value, selMonth.value)
})

onMounted(async () => {
  await firmStore.load()
  await store.load()
  if (periodStaff.value.length) {
    payslipStaffId.value = periodStaff.value[0].id
    ledgerStaffId.value = periodStaff.value[0].id
  }
})
</script>

<template>
  <div class="p-4 sm:p-6 max-w-6xl mx-auto pb-24">
    <header class="mb-4">
      <h1 class="text-xl sm:text-2xl font-bold text-navy">Payroll</h1>
      <p class="text-xs sm:text-sm text-slate-500">
        Staff, attendance, salary &amp; advances — max {{ MAX_STAFF }} staff · monthly ÷ month days (30/31)
      </p>
      <p class="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 mt-2">
        💾 Staff list, attendance, and salary runs are in the <strong>JSON backup</strong> and <strong>Supabase cloud sync</strong> (Settings → Sync Now). Run migrations <code>011</code> and <code>012</code>.
      </p>
    </header>

    <div class="flex flex-wrap items-center gap-2 mb-4">
      <label class="text-sm font-semibold text-slate-600">Salary month</label>
      <input v-model="period" type="month" class="pp-input !w-auto" />
      <label class="text-sm font-semibold text-slate-600">Advance from</label>
      <input v-model="advanceFrom" type="date" class="pp-input !w-auto" :disabled="currentRun?.status === 'paid'" />
      <label class="text-sm font-semibold text-slate-600">Advance to</label>
      <input v-model="advanceTo" type="date" class="pp-input !w-auto" :disabled="currentRun?.status === 'paid'" />
      <label class="text-sm font-semibold text-slate-600">Advance sort</label>
      <select v-model="advanceSortMode" class="pp-input !w-auto">
        <option value="date">Date wise</option>
        <option value="amount">Amount wise</option>
      </select>
      <button
        type="button"
        class="pp-btn pp-btn-primary !py-1.5"
        :disabled="currentRun?.status === 'paid'"
        @click="calculateSalary"
      >
        Calculate
      </button>
      <span v-if="currentRun" class="text-xs pp-badge" :class="{
        'bg-slate-100 text-slate-600': currentRun.status === 'draft',
        'bg-amber-100 text-amber-800': currentRun.status === 'finalized',
        'bg-sky-100 text-sky-800': currentRun.status === 'partial',
        'bg-emerald-100 text-emerald-800': currentRun.status === 'paid',
      }">{{ currentRun.status }}</span>
    </div>

    <nav class="flex gap-1 overflow-x-auto pb-2 mb-4 -mx-1 px-1 scrollbar-thin">
      <button
        v-for="t in tabs"
        :key="t.id"
        type="button"
        class="shrink-0 px-3 py-2 rounded-lg text-sm font-semibold transition-colors"
        :class="tab === t.id ? 'bg-navy text-white' : 'bg-slate-100 text-slate-600'"
        @click="tab = t.id"
      >
        {{ t.icon }} {{ t.label }}
      </button>
    </nav>

    <!-- STAFF -->
    <section v-if="tab === 'staff'" class="space-y-3">
      <div class="flex justify-between items-center">
        <span class="text-sm text-slate-500">{{ store.staffList.length }} / {{ MAX_STAFF }} staff</span>
        <button class="pp-btn pp-btn-primary !py-2" @click="openAddStaff">+ Add Staff</button>
      </div>
      <div v-if="store.staffList.length === 0" class="pp-card p-8 text-center text-slate-400">
        <div class="text-4xl mb-2">👤</div>
        Add your first staff member.
      </div>
      <div v-for="s in store.staffList" :key="s.id" class="pp-card p-4 flex flex-wrap gap-3 justify-between items-start">
        <div class="min-w-0 flex-1">
          <div class="font-bold text-navy flex items-center gap-2 flex-wrap">
            <span v-if="s.employee_code" class="pp-badge bg-slate-800 text-white font-mono text-[10px]">{{ s.employee_code }}</span>
            {{ s.name }}
            <span v-if="s.joining_date" class="pp-badge bg-sky-100 text-sky-700">Joined {{ fmtLeavingDate(s.joining_date) }}</span>
            <span v-if="s.leaving_date" class="pp-badge bg-rose-100 text-rose-700">Left {{ fmtLeavingDate(s.leaving_date) }}</span>
            <span v-else-if="!s.is_active" class="pp-badge bg-slate-200 text-slate-600">Inactive</span>
          </div>
          <div class="text-xs text-slate-500 mt-1">
            {{ s.designation || '—' }} ·
            <span class="font-semibold">{{ s.pay_type === 'monthly' ? 'Monthly' : 'Daily wage' }}</span>
            · {{ staffDutyHours(s) }}h day
            · ₹{{ staffSalaryForPeriod(s, currentPeriod()).toLocaleString('en-IN') }}/mo
            <span v-if="staffSalaryHistory(s).length > 1" class="text-slate-400">(revised)</span>
          </div>
          <div v-if="s.pay_type === 'daily_wage'" class="text-xs text-emerald-700 mt-1">
            Daily ₹{{ s.daily_wage }} · Hourly ₹{{ s.hourly_wage }}
          </div>
          <div v-if="s.leaving_date" class="text-xs text-rose-600 mt-1">
            Shown in payroll through the leaving month, then hidden.
          </div>
          <div v-if="s.phone" class="text-xs text-slate-400 mt-0.5">{{ s.phone }}</div>
        </div>
        <div class="flex gap-2 flex-wrap">
          <button class="pp-btn pp-btn-ghost !py-1.5" @click="openSalaryIncrement(s)">Salary</button>
          <button class="pp-btn pp-btn-ghost !py-1.5" @click="openEditStaff(s)">Edit</button>
          <button class="pp-btn pp-btn-danger !py-1.5" @click="store.removeStaff(s.id)">Remove</button>
        </div>
      </div>
    </section>

    <!-- ATTENDANCE -->
    <section v-else-if="tab === 'attendance'" class="space-y-3">
      <div
        class="rounded-lg border px-3 py-3 flex flex-wrap items-center justify-between gap-2"
        :class="canEditAttendance ? 'bg-amber-50 border-amber-300' : 'bg-slate-50 border-slate-200'"
      >
        <div class="text-xs leading-relaxed" :class="canEditAttendance ? 'text-amber-900' : 'text-slate-600'">
          <template v-if="currentRun?.status === 'paid'">
            <strong>Paid month locked</strong> — this month is paid, so attendance cannot be changed.
          </template>
          <template v-else-if="canEditAttendance">
            <strong>Edit mode on</strong> — separate feeds above for monthly salary and daily wage. The grid below is a read-only overview.
          </template>
          <template v-else>
            <strong>View only</strong> — tap Edit, then enter attendance quickly from the keyboard.
          </template>
        </div>
        <button
          v-if="currentRun?.status !== 'paid' && !canEditAttendance"
          type="button"
          class="pp-btn pp-btn-primary !py-2 shrink-0"
          @click="startAttendanceEdit"
        >
          ✏️ Edit attendance
        </button>
        <button
          v-else-if="canEditAttendance"
          type="button"
          class="pp-btn pp-btn-ghost !py-2 shrink-0 border-amber-400"
          @click="stopAttendanceEdit"
        >
          ✓ Done editing
        </button>
      </div>

      <template v-if="periodStaff.length > 0 && currentRun">
        <div class="pp-card p-3 border-navy/20 bg-slate-50/80 space-y-3">
          <h3 class="text-sm font-bold text-navy flex items-center gap-2">
            📋 Monthly salary — attendance feed
            <span class="pp-badge bg-navy text-white text-[10px]">{{ periodStaffMonthly.length }}</span>
          </h3>
          <PayrollKeyboardAttendance
            pay-type="monthly"
            input-id-prefix="feed-monthly-"
            :show-clear-day-tools="true"
            :staff="periodStaff"
            :lines="currentRun.lines"
            :year="selYear"
            :month="selMonth"
            :day-cols="dayCols"
            :editable="canEditAttendance"
            @save="saveKeyboardAttendance"
            @clear-day="bulkClearOneDay"
          />
        </div>

        <div class="pp-card p-3 border-emerald-300/60 bg-emerald-50/40 space-y-3">
          <h3 class="text-sm font-bold text-emerald-900 flex items-center gap-2">
            📋 Daily wage — attendance feed
            <span class="pp-badge bg-emerald-700 text-white text-[10px]">{{ periodStaffDaily.length }}</span>
          </h3>
          <PayrollKeyboardAttendance
            pay-type="daily_wage"
            input-id-prefix="feed-daily-"
            :show-clear-day-tools="false"
            :staff="periodStaff"
            :lines="currentRun.lines"
            :year="selYear"
            :month="selMonth"
            :day-cols="dayCols"
            :editable="canEditAttendance"
            @save="saveKeyboardAttendance"
            @clear-day="bulkClearOneDay"
          />
        </div>
      </template>

      <h3 v-if="periodStaff.length > 0 && currentRun" class="text-sm font-bold text-slate-700 px-1 pt-2">
        📅 Month grid (all staff — overview)
      </h3>

      <p v-if="canEditAttendance" class="text-xs text-slate-500 px-1">
        Grid: tap a date to bulk-select · <strong>✓all</strong> = mark all present · <strong>✕all</strong> = clear that day for everyone
      </p>

      <div v-if="periodStaff.length > 0 && currentRun" class="flex flex-wrap gap-2 px-1">
        <button
          type="button"
          class="pp-btn pp-btn-success !py-1.5 !text-xs"
          @click="shareAllStaffHoursWhatsApp"
        >
          💬 WhatsApp hours (all staff)
        </button>
        <button
          type="button"
          class="pp-btn pp-btn-primary !py-1.5 !text-xs"
          @click="downloadAllPayslipsPdf"
        >
          📄 Day-wise PDF (all)
        </button>
      </div>

      <div v-if="periodStaff.length > 0 && canEditAttendance" class="pp-card p-3 flex flex-wrap gap-2 items-center">
        <span class="text-xs font-semibold text-slate-600 w-full sm:w-auto">Bulk (all staff):</span>
        <button
          type="button"
          class="pp-btn pp-btn-primary !py-1.5 !text-xs"
          :disabled="!selectedBulkCount || currentRun?.status === 'paid'"
          @click="bulkMarkSelected('full')"
        >
          ✓ All present ({{ selectedBulkCount }} days)
        </button>
        <button
          type="button"
          class="pp-btn pp-btn-ghost !py-1.5 !text-xs border-violet-200 text-violet-800"
          :disabled="!selectedBulkCount || currentRun?.status === 'paid'"
          @click="bulkMarkSelected('holiday')"
        >
          🏭 Holiday ({{ selectedBulkCount }} days)
        </button>
        <button
          type="button"
          class="pp-btn pp-btn-ghost !py-1.5 !text-xs border-indigo-200 text-indigo-800"
          :disabled="currentRun?.status === 'paid'"
          @click="bulkAllSundays"
        >
          ☀ All Sundays ({{ sundaysThisMonth.length }})
        </button>
        <button
          type="button"
          class="pp-btn pp-btn-ghost !py-1.5 !text-xs text-rose-700 border-rose-200"
          :disabled="!selectedBulkCount || currentRun?.status === 'paid'"
          @click="bulkClearSelected"
        >
          ✕ Clear selected ({{ selectedBulkCount }} days)
        </button>
      </div>

      <div v-if="periodStaff.length === 0" class="pp-card p-6 text-center text-slate-400">
        No staff for this month. Add them on the Staff tab, or check leaving dates.
      </div>
      <div v-else class="overflow-x-auto -mx-4 px-4">
        <table class="text-xs border-collapse min-w-max">
          <thead>
            <tr>
              <th class="sticky left-0 z-10 bg-white border border-slate-200 px-2 py-2 text-left min-w-[100px]">Staff</th>
              <th
                v-for="d in dayCols"
                :key="d"
                class="border border-slate-200 px-0.5 py-1 min-w-[36px] text-center align-top"
                :class="isSunday(selYear, selMonth, d) ? 'bg-indigo-50' : ''"
              >
                <button
                  v-if="canEditAttendance"
                  type="button"
                  class="block w-full text-[10px] font-semibold rounded px-0.5 py-0.5"
                  :class="isBulkDaySelected(d) ? 'bg-navy text-white' : 'text-slate-600 hover:bg-slate-100'"
                  @click="toggleBulkDay(d)"
                >
                  {{ Number(d) }}
                </button>
                <span v-else class="block text-[10px] font-semibold text-slate-500 py-0.5">{{ Number(d) }}</span>
                <button
                  v-if="canEditAttendance"
                  type="button"
                  class="block w-full text-[9px] text-emerald-700 font-bold mt-0.5 hover:underline"
                  title="Mark all staff present"
                  @click.stop="bulkPresentOneDay(d)"
                >
                  ✓all
                </button>
                <button
                  v-if="canEditAttendance"
                  type="button"
                  class="block w-full text-[9px] text-rose-700 font-bold mt-0.5 hover:underline"
                  title="Clear all staff this day"
                  @click.stop="bulkClearOneDay(d)"
                >
                  ✕all
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in periodStaff" :key="s.id">
              <td class="sticky left-0 z-10 bg-white border border-slate-200 px-2 py-2 font-semibold text-navy max-w-[140px]">
                <div class="flex items-center gap-1 min-w-0">
                  <span class="truncate">{{ s.name }}</span>
                  <span class="shrink-0 text-[10px] font-bold text-slate-500" :title="`Duty hours this month: ${monthDutyHours(s)}`">{{ monthDutyHours(s) }}h</span>
                  <button
                    type="button"
                    class="shrink-0 text-[10px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-800 hover:bg-emerald-200"
                    title="Send day-wise hours on WhatsApp"
                    @click="shareStaffHoursWhatsApp(s.id)"
                  >
                    💬
                  </button>
                </div>
              </td>
              <td
                v-for="d in dayCols"
                :key="d"
                class="border border-slate-200 p-0.5"
                :class="[
                  isSunday(selYear, selMonth, d) ? 'bg-indigo-50/50' : '',
                  !isStaffEmployedOnDay(s, selYear, selMonth, d) ? 'bg-slate-100' : '',
                ]"
              >
                <button
                  v-if="canEditAttendance && isStaffEmployedOnDay(s, selYear, selMonth, d)"
                  type="button"
                  class="min-w-8 h-8 px-0.5 rounded text-[9px] font-bold flex items-center justify-center"
                  :class="dayCellClass(dayFor(s.id, d), monthDutyHours(s))"
                  @click="openDayActionMenu(s.id, d)"
                >
                  {{ dayCellLabel(dayFor(s.id, d), monthDutyHours(s)) }}
                </button>
                <span
                  v-else-if="!isStaffEmployedOnDay(s, selYear, selMonth, d)"
                  class="min-w-8 h-8 px-0.5 rounded text-[9px] font-bold flex items-center justify-center text-slate-300"
                  title="Before joining or after leaving — attendance not allowed"
                >
                  —
                </span>
                <span
                  v-else
                  class="min-w-8 h-8 px-0.5 rounded text-[9px] font-bold flex items-center justify-center"
                  :class="dayCellClass(dayFor(s.id, d), monthDutyHours(s))"
                >
                  {{ dayCellLabel(dayFor(s.id, d), monthDutyHours(s)) }}
                </span>
              </td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="bg-emerald-50 border-t-2 border-emerald-200">
              <td class="sticky left-0 z-10 bg-emerald-50 border border-slate-200 px-2 py-2 font-bold text-emerald-900 text-[10px] leading-tight">
                Salary expense<br><span class="font-normal text-emerald-700">(per day)</span>
              </td>
              <td
                v-for="d in dayCols"
                :key="'exp-' + d"
                class="border border-slate-200 px-0.5 py-1 text-center align-middle min-w-[36px]"
                :class="isSunday(selYear, selMonth, d) ? 'bg-emerald-100/80' : ''"
                :title="daySalaryExpense[d] > 0 ? `Day ${Number(d)} — all staff: ₹${daySalaryExpense[d].toLocaleString('en-IN')}` : ''"
              >
                <span
                  class="block text-[9px] font-bold leading-tight"
                  :class="daySalaryExpense[d] > 0 ? 'text-emerald-800' : 'text-slate-300'"
                >
                  {{ fmtDaySalaryExpense(daySalaryExpense[d]) }}
                </span>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div
        v-if="periodStaff.length > 0 && attendanceSalaryExpenseTotal > 0"
        class="pp-card p-3 flex flex-wrap items-center justify-between gap-2 bg-emerald-50 border-emerald-200"
      >
        <span class="text-xs text-emerald-800">
          Total salary expense for marked days ({{ periodLabel(period) }})
        </span>
        <span class="font-bold text-emerald-900">₹{{ attendanceSalaryExpenseTotal.toLocaleString('en-IN') }}</span>
      </div>
      <p v-if="periodStaff.length > 0" class="text-[10px] text-slate-400 px-1">
        Daily rate = monthly salary ÷ days in the month. Turn Sunday and holiday rest pay on or off per staff on the Salary tab.
        Marking a holiday or Sunday does not change duty or OT already entered. Work on a weekly off = full daily pay + OT. Blank = 0 pay.
      </p>
    </section>

    <!-- SALARY -->
    <section v-else-if="tab === 'salary'" class="space-y-4">
      <div class="flex flex-wrap gap-2 items-center">
        <p v-if="currentRun?.status === 'draft'" class="text-xs text-amber-700">
          Select the full month and the advance date range for {{ periodLabel(period) }}, then tap <strong>Calculate</strong>.
        </p>
        <p v-else-if="currentRun?.status === 'finalized'" class="text-xs text-emerald-700">
          Calculated — {{ periodLabel(period) }} salary and advances from {{ advanceFrom }} to {{ advanceTo }} are adjusted.
        </p>
        <button
          v-if="currentRun"
          type="button"
          class="pp-btn pp-btn-success !py-2"
          @click="shareAllStaffHoursWhatsApp"
        >
          💬 WhatsApp hours (all)
        </button>
        <button
          v-if="currentRun?.lines?.length"
          type="button"
          class="pp-btn pp-btn-primary !py-2"
          @click="downloadAllPayslipsPdf"
        >
          📄 Day-wise PDF (all)
        </button>
      </div>
      <div v-if="!currentRun" class="pp-card p-6 text-center text-slate-400">Select month &amp; mark attendance.</div>
      <template v-else>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div class="pp-card p-3 text-center">
            <div class="text-xs text-slate-500">Gross</div>
            <div class="font-bold text-navy">₹{{ currentRun.total_earned.toLocaleString('en-IN') }}</div>
          </div>
          <div class="pp-card p-3 text-center">
            <div class="text-xs text-slate-500">Advance</div>
            <div class="font-bold text-amber-700">₹{{ currentRun.total_advance.toLocaleString('en-IN') }}</div>
          </div>
          <div class="pp-card p-3 text-center">
            <div class="text-xs text-slate-500">Other ded.</div>
            <div class="font-bold">₹{{ currentRun.total_other.toLocaleString('en-IN') }}</div>
          </div>
          <div class="pp-card p-3 text-center bg-emerald-50 border-emerald-200">
            <div class="text-xs text-emerald-700">Net pay</div>
            <div class="font-bold" :class="currentRun.total_net < 0 ? 'text-rose-700' : 'text-emerald-800'">
              {{ formatPayrollMoney(currentRun.total_net) }}
            </div>
          </div>
        </div>

        <div class="pp-card p-3 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 class="text-sm font-bold text-navy">Duty hours summary</h3>
              <p class="text-[11px] text-slate-500 mt-0.5">
                Expected = full month minus Sundays and holidays ({{ monthWorkingDays }} days). 8h staff × 8, 12h staff × 12. Joining date is ignored.
                Actual = duty + OT entered. Sunday and holiday pay is controlled by the checkbox.
              </p>
            </div>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="pp-btn pp-btn-ghost !py-1 !text-xs border-emerald-200 text-emerald-800"
                :disabled="currentRun.status === 'paid'"
                @click="setGrantPaidOffsAll(true)"
              >
                All Sun/Hol ON
              </button>
              <button
                type="button"
                class="pp-btn pp-btn-ghost !py-1 !text-xs border-rose-200 text-rose-700"
                :disabled="currentRun.status === 'paid'"
                @click="setGrantPaidOffsAll(false)"
              >
                All Sun/Hol OFF
              </button>
            </div>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-sm min-w-[640px]">
              <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
                <tr>
                  <th class="text-left px-2 py-1.5">Staff</th>
                  <th class="text-right px-2 py-1.5" title="Working days × staff day (8h or 12h)">Expected h</th>
                  <th class="text-right px-2 py-1.5" title="Duty + OT entered">Actual (duty+OT)</th>
                  <th class="text-right px-2 py-1.5" title="Actual − Expected">Diff</th>
                  <th class="text-right px-2 py-1.5">OT h</th>
                  <th class="text-right px-2 py-1.5">Paid h</th>
                  <th class="text-center px-2 py-1.5">Duty full?</th>
                  <th class="text-center px-2 py-1.5">Sun/Hol pay</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="line in sortedSalaryLines"
                  :key="'duty-sum-' + line.staff_id"
                  class="border-t border-slate-100"
                >
                  <td class="px-2 py-1.5 font-semibold">{{ line.staff_name }}</td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono text-slate-600">{{ line.expected_duty_hours ?? monthExpectedDuty }}</td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono font-semibold">{{ lineActualDuty(line) }}</td>
                  <td
                    class="px-2 py-1.5 text-right tabular-nums font-mono text-xs font-semibold"
                    :class="lineDutyDiff(line) >= 0 ? 'text-emerald-700' : 'text-rose-600'"
                  >
                    {{ lineDutyDiff(line) > 0 ? '+' : '' }}{{ lineDutyDiff(line) }}
                  </td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono">{{ line.total_ot_hours ?? 0 }}</td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono font-semibold">{{ line.total_paid_hours ?? 0 }}</td>
                  <td class="px-2 py-1.5 text-center">
                    <span
                      class="text-[10px] font-bold px-1.5 py-0.5 rounded"
                      :class="line.duty_complete ? 'bg-sky-50 text-sky-800' : 'bg-slate-100 text-slate-500'"
                      :title="line.duty_complete ? 'Full duty on every working day' : 'Some days incomplete, blank, or absent'"
                    >
                      {{ line.duty_complete ? 'Yes' : 'No' }}
                    </span>
                  </td>
                  <td class="px-2 py-1.5 text-center">
                    <label class="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        class="w-4 h-4"
                        :checked="lineGrantsPaidOffs(line)"
                        :disabled="currentRun.status === 'paid'"
                        @change="setGrantPaidOffs(line.staff_id, ($event.target as HTMLInputElement).checked)"
                      />
                      <span
                        class="text-[10px] font-bold"
                        :class="lineGrantsPaidOffs(line) ? 'text-emerald-700' : 'text-rose-600'"
                      >
                        {{ lineGrantsPaidOffs(line) ? 'ON' : 'OFF' }}
                      </span>
                    </label>
                  </td>
                </tr>
              </tbody>
              <tfoot>
                <tr class="border-t-2 border-slate-200 bg-slate-50 font-semibold">
                  <td class="px-2 py-1.5">Total</td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono text-slate-600">
                    {{ sortedSalaryLines.reduce((s, l) => s + (l.expected_duty_hours ?? monthExpectedDuty), 0) }}
                  </td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono">
                    {{ sortedSalaryLines.reduce((s, l) => s + lineActualDuty(l), 0) }}
                  </td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono text-xs">
                    {{
                      (() => {
                        const d = sortedSalaryLines.reduce((s, l) => s + lineDutyDiff(l), 0)
                        return (d > 0 ? '+' : '') + d
                      })()
                    }}
                  </td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono">
                    {{ sortedSalaryLines.reduce((s, l) => s + (l.total_ot_hours || 0), 0) }}
                  </td>
                  <td class="px-2 py-1.5 text-right tabular-nums font-mono">
                    {{ sortedSalaryLines.reduce((s, l) => s + (l.total_paid_hours || 0), 0) }}
                  </td>
                  <td class="px-2 py-1.5 text-center text-xs text-slate-600">
                    {{ sortedSalaryLines.filter((l) => l.duty_complete).length }}/{{ sortedSalaryLines.length }}
                  </td>
                  <td class="px-2 py-1.5 text-center text-xs text-slate-600">
                    {{ sortedSalaryLines.filter((l) => lineGrantsPaidOffs(l)).length }}/{{ sortedSalaryLines.length }}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        <div class="pp-card overflow-x-auto">
          <table class="w-full text-sm min-w-[520px]">
            <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
              <tr>
                <th class="px-3 py-2" :class="salarySort.thClass('staff_name')" @click="salarySort.toggle('staff_name')">Staff{{ salarySort.indicator('staff_name') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('duty', 'right')" @click="salarySort.toggle('duty', 'desc')">Duty h{{ salarySort.indicator('duty') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('off_unpaid', 'right')" @click="salarySort.toggle('off_unpaid', 'desc')">Off unpaid{{ salarySort.indicator('off_unpaid') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('ot', 'right')" @click="salarySort.toggle('ot', 'desc')">OT h{{ salarySort.indicator('ot') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('paid_h', 'right')" @click="salarySort.toggle('paid_h', 'desc')">Paid h{{ salarySort.indicator('paid_h') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('earned', 'right')" @click="salarySort.toggle('earned', 'desc')">Earned{{ salarySort.indicator('earned') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('adv', 'right')" @click="salarySort.toggle('adv', 'desc')">Adv{{ salarySort.indicator('adv') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('other', 'right')" @click="salarySort.toggle('other', 'desc')">Other{{ salarySort.indicator('other') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('net', 'right')" @click="salarySort.toggle('net', 'desc')">Net{{ salarySort.indicator('net') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('paid', 'right')" @click="salarySort.toggle('paid', 'desc')">Paid{{ salarySort.indicator('paid') }}</th>
                <th class="px-2 py-2" :class="salarySort.thClass('balance', 'right')" @click="salarySort.toggle('balance', 'desc')">Balance{{ salarySort.indicator('balance') }}</th>
                <th class="text-right px-3 py-2">Pay</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="line in sortedSalaryLines" :key="line.staff_id" class="border-t border-slate-100">
                <td class="px-3 py-2 font-semibold">
                  <div class="flex items-center gap-1">
                    <span>{{ line.staff_name }}</span>
                    <button
                      type="button"
                      class="text-[10px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-800 hover:bg-emerald-200"
                      title="Send hours on WhatsApp"
                      @click="shareStaffHoursWhatsApp(line.staff_id)"
                    >
                      💬
                    </button>
                    <button
                      type="button"
                      class="text-[10px] px-1 py-0.5 rounded bg-sky-100 text-sky-800 hover:bg-sky-200"
                      title="Day-wise salary PDF"
                      @click="downloadStaffPayslipPdf(line.staff_id)"
                    >
                      📄
                    </button>
                  </div>
                </td>
                <td class="px-2 py-2 text-right text-xs">{{ line.total_duty_hours ?? 0 }}</td>
                <td class="px-2 py-2 text-right text-xs text-rose-600">{{ line.total_off_unpaid_hours ?? 0 }}</td>
                <td class="px-2 py-2 text-right text-xs">{{ line.total_ot_hours ?? 0 }}</td>
                <td class="px-2 py-2 text-right text-xs font-semibold">{{ line.total_paid_hours ?? 0 }}</td>
                <td class="px-2 py-2 text-right">₹{{ line.earned.toLocaleString('en-IN') }}</td>
                <td class="px-2 py-2 text-right" :class="advanceExceedsEarned(line) ? 'text-rose-700 font-semibold' : 'text-amber-700'">
                  ₹{{ line.advance_deduction.toLocaleString('en-IN') }}
                  <span v-if="advanceExceedsEarned(line)" class="block text-[10px]">exceeds salary</span>
                </td>
                <td class="px-2 py-2 text-right">
                  <input
                    type="number"
                    min="0"
                    class="pp-input !w-16 !py-1 !text-right text-xs"
                    :value="line.other_deduction"
                    :disabled="currentRun.status === 'paid'"
                    @change="setOtherDeduction(line.staff_id, Number(($event.target as HTMLInputElement).value))"
                  />
                </td>
                <td class="px-3 py-2 text-right font-bold" :class="line.net_pay < 0 ? 'text-rose-700' : ''">₹{{ line.net_pay.toLocaleString('en-IN') }}</td>
                <td class="px-2 py-2 text-right text-emerald-700">₹{{ (line.paid_amount || 0).toLocaleString('en-IN') }}</td>
                <td class="px-2 py-2 text-right font-semibold" :class="lineBalanceDue(line) < 0 ? 'text-rose-700' : 'text-amber-800'">
                  {{ formatPayrollMoney(lineBalanceDue(line)) }}
                </td>
                <td class="px-3 py-2 text-right">
                  <div v-if="line.pay_status === 'paid' || lineHasRecordedPayment(line)" class="inline-flex flex-col items-end gap-1">
                    <span class="text-xs text-emerald-700 font-semibold">Done</span>
                    <button
                      type="button"
                      class="text-[10px] text-amber-800 underline hover:no-underline"
                      title="Remove the payment lock so attendance can be edited"
                      @click="unlockStaffPay(line.staff_id, line.staff_name)"
                    >
                      Unlock
                    </button>
                  </div>
                  <span v-else-if="lineBalanceDue(line) < 0" class="text-xs text-rose-600 font-semibold">Recovery</span>
                  <button
                    v-else-if="lineBalanceDue(line) > 0"
                    type="button"
                    class="pp-btn pp-btn-primary !py-1 !px-2 text-xs"
                    @click="openStaffPay(line.staff_id, lineBalanceDue(line))"
                  >
                    Pay
                  </button>
                  <span v-else class="text-xs text-slate-400">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="currentRun.status !== 'paid'" class="pp-card p-4 space-y-3">
          <h3 class="font-bold text-navy">Pay all remaining (combined voucher → 5101)</h3>
          <p class="text-xs text-slate-500">You can also record a different amount per staff with Pay above. A combined voucher posts when every balance is cleared.</p>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label class="pp-label">Payment mode</label>
              <select v-model="paymentMode" class="pp-input">
                <option value="transfer">Bank transfer</option>
                <option value="cash">Cash</option>
              </select>
            </div>
            <div>
              <label class="pp-label">Payment date</label>
              <input v-model="paymentDate" type="date" class="pp-input" />
            </div>
            <div class="flex items-end">
              <button class="pp-btn pp-btn-primary w-full" @click="paySalary">Post payment voucher</button>
            </div>
          </div>
        </div>
        <p v-else class="text-sm text-emerald-700">Paid — voucher in Accounting.</p>
      </template>
    </section>

    <!-- ADVANCE -->
    <section v-else-if="tab === 'advance'" class="space-y-3">
      <div class="pp-card p-3 bg-amber-50 border border-amber-200 flex flex-wrap items-end gap-2">
        <div>
          <label class="pp-label !mb-1">Reset adjusted advances — month</label>
          <input v-model="resetAdvanceMonth" type="month" class="pp-input !w-auto" />
        </div>
        <button
          type="button"
          class="pp-btn pp-btn-danger !py-1.5"
          @click="resetAdvanceAdjustments"
        >
          Reset adjusted
        </button>
        <p class="text-xs text-amber-800 w-full">
          <template v-if="adjustedAdvancesForMonth.length">
            {{ adjustedAdvancesForMonth.length }} advances are marked adjusted in {{ periodLabel(resetAdvanceMonth) }}. Reset will make them pending again.
          </template>
          <template v-else>
            No adjusted advances in {{ periodLabel(resetAdvanceMonth) }}. You can still remove the advance deduction from the salary run.
          </template>
        </p>
      </div>
      <div class="flex flex-wrap gap-2 items-center justify-between">
        <button class="pp-btn pp-btn-primary" @click="openAdvance">+ Record advance</button>
        <p class="text-xs text-slate-500">Calculate adjusts advances from {{ advanceFrom }} to {{ advanceTo }} against {{ periodLabel(period) }} salary. Rule: an advance dated the 1st–8th is adjusted in the previous month’s salary.</p>
      </div>
      <div v-if="sortedAdvancesTable.length === 0" class="pp-card p-6 text-center text-slate-400">No advances in this range.</div>
      <div v-else class="pp-card overflow-x-auto">
        <table class="w-full text-sm min-w-[640px]">
          <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
            <tr>
              <th class="px-3 py-2" :class="advanceColSort.thClass('date')" @click="advanceColSort.toggle('date', 'desc')">Date{{ advanceColSort.indicator('date') }}</th>
              <th class="px-3 py-2">Adjust month</th>
              <th class="px-3 py-2" :class="advanceColSort.thClass('staff_name')" @click="advanceColSort.toggle('staff_name')">Staff{{ advanceColSort.indicator('staff_name') }}</th>
              <th class="px-3 py-2" :class="advanceColSort.thClass('amount', 'right')" @click="advanceColSort.toggle('amount', 'desc')">Amount{{ advanceColSort.indicator('amount') }}</th>
              <th class="px-3 py-2" :class="advanceColSort.thClass('mode')" @click="advanceColSort.toggle('mode')">Mode{{ advanceColSort.indicator('mode') }}</th>
              <th class="px-3 py-2" :class="advanceColSort.thClass('status')" @click="advanceColSort.toggle('status')">Status{{ advanceColSort.indicator('status') }}</th>
              <th class="px-3 py-2" :class="advanceColSort.thClass('narration')" @click="advanceColSort.toggle('narration')">Narration{{ advanceColSort.indicator('narration') }}</th>
              <th class="text-right px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in sortedAdvancesTable" :key="a.id" class="border-t border-slate-100">
              <td class="px-3 py-2 text-xs text-slate-500">{{ a.date }}</td>
              <td class="px-3 py-2 text-xs font-medium text-navy">{{ periodLabel(a.payroll_period || advancePayrollPeriod(a) || '—') }}</td>
              <td class="px-3 py-2 font-semibold text-navy">{{ a.staff_name }}</td>
              <td class="px-3 py-2 text-right font-bold">₹{{ a.amount.toLocaleString('en-IN') }}</td>
              <td class="px-3 py-2 text-xs">{{ a.mode }}</td>
              <td class="px-3 py-2 text-xs">
                <span v-if="a.applied_period" class="font-medium text-emerald-700">{{ advanceAdjustedInLabel(a.applied_period) }}</span>
                <span v-else class="text-amber-600">Pending adjust</span>
              </td>
              <td class="px-3 py-2 text-xs text-slate-500">{{ a.narration || '—' }}</td>
              <td class="px-3 py-2 text-right whitespace-nowrap">
                <template v-if="!a.applied_period">
                  <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 text-xs" @click="openEditAdvance(a)">Edit</button>
                  <button type="button" class="pp-btn pp-btn-danger !py-1 !px-2 text-xs" @click="deleteAdvance(a.id)">Delete</button>
                </template>
                <span v-else class="text-[10px] text-slate-400">Edit and delete locked</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- LEDGER -->
    <section v-else-if="tab === 'ledger'" class="space-y-3">
      <div class="flex flex-wrap gap-2 items-center">
        <label class="text-sm font-semibold text-slate-600">Staff</label>
        <select v-model="ledgerStaffId" class="pp-input max-w-xs">
          <option v-for="s in store.staffList" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </div>
      <div v-if="!staffLedger" class="pp-card p-6 text-center text-slate-400">Select a staff member.</div>
      <template v-else>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
          <div class="pp-card p-3 text-center"><div class="text-xs text-slate-500">Earned</div><div class="font-bold">₹{{ staffLedger.totals.earned.toLocaleString('en-IN') }}</div></div>
          <div class="pp-card p-3 text-center"><div class="text-xs text-slate-500">Advances</div><div class="font-bold text-amber-700">₹{{ staffLedger.totals.advancesGiven.toLocaleString('en-IN') }}</div></div>
          <div class="pp-card p-3 text-center"><div class="text-xs text-slate-500">Paid</div><div class="font-bold text-emerald-700">₹{{ staffLedger.totals.paid.toLocaleString('en-IN') }}</div></div>
        </div>
        <div class="pp-card p-3 text-sm text-slate-600">
          Balance due (company owes staff): <strong class="text-navy">₹{{ staffLedger.totals.balanceDue.toLocaleString('en-IN') }}</strong>
        </div>
        <div class="pp-card overflow-x-auto">
          <table class="w-full text-sm min-w-[640px]">
            <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
              <tr>
                <th class="text-left px-3 py-2">Date</th>
                <th class="text-left px-3 py-2">Particulars</th>
                <th class="text-right px-2 py-2">Debit</th>
                <th class="text-right px-2 py-2">Credit</th>
                <th class="text-right px-3 py-2">Balance</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in staffLedger.rows" :key="row.id" class="border-t border-slate-100">
                <td class="px-3 py-2 text-xs">{{ row.date }}</td>
                <td class="px-3 py-2">{{ row.label }}</td>
                <td class="px-2 py-2 text-right text-amber-700">{{ row.debit ? `₹${row.debit.toLocaleString('en-IN')}` : '—' }}</td>
                <td class="px-2 py-2 text-right text-emerald-700">{{ row.credit ? `₹${row.credit.toLocaleString('en-IN')}` : '—' }}</td>
                <td class="px-3 py-2 text-right font-semibold">₹{{ row.balance.toLocaleString('en-IN') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </section>

    <!-- PAYSLIP -->
    <section v-else-if="tab === 'payslip'" class="space-y-4">
      <div class="flex flex-wrap gap-2 items-center print:hidden">
        <select v-model="payslipStaffId" class="pp-input max-w-xs">
          <option v-for="s in periodStaff" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
        <button class="pp-btn pp-btn-ghost" @click="printPayslip">Print payslip</button>
        <button class="pp-btn pp-btn-primary" @click="downloadCurrentPayslipPdf" title="Day-wise PDF for this staff member">
          PDF (this staff)
        </button>
        <button class="pp-btn pp-btn-success" @click="downloadAllPayslipsPdf" title="One PDF for all staff, with day-wise detail for each">
          Day-wise PDF (all)
        </button>
        <button
          v-if="payslipStaffId"
          type="button"
          class="pp-btn pp-btn-success"
          @click="shareStaffHoursWhatsApp(payslipStaffId)"
        >
          💬 WhatsApp hours
        </button>
      </div>
      <div v-if="!payslipLine" class="pp-card p-6 text-center text-slate-400">No salary data for this month.</div>
      <div v-else id="payslip-print" class="pp-card p-6 max-w-2xl mx-auto border-2 border-slate-200">
        <div class="text-center border-b border-slate-200 pb-3 mb-3">
          <div class="font-bold text-lg text-navy">{{ firmStore.activeFirm?.name || 'Firm' }}</div>
          <div class="text-sm text-slate-500">Payslip — {{ periodLabel(period) }}</div>
          <div class="text-xs text-slate-400">Advances {{ advanceFrom }} → {{ advanceTo }}</div>
        </div>
        <div class="space-y-1 text-sm mb-4">
          <div><span class="text-slate-500">Employee:</span> <strong>{{ payslipLine.staff_name }}</strong></div>
          <div><span class="text-slate-500">Type:</span> {{ payrollPayTypeLabel(payslipLine.pay_type) }}</div>
          <div><span class="text-slate-500">Duty hours:</span> {{ payslipLine.total_duty_hours ?? 0 }}</div>
          <div><span class="text-slate-500">Off unpaid:</span> {{ payslipLine.total_off_unpaid_hours ?? 0 }} hr</div>
          <div><span class="text-slate-500">OT hours:</span> {{ payslipLine.total_ot_hours ?? 0 }}</div>
          <div><span class="text-slate-500">Paid hours:</span> {{ payslipLine.total_paid_hours ?? 0 }}</div>
          <div class="text-xs text-slate-400">Days: {{ payslipLine.days_present }} present · {{ payslipLine.days_half }} partial · {{ payslipLine.days_absent }} absent · {{ payslipLine.days_leave }} leave</div>
        </div>
        <table class="w-full text-sm border-t border-slate-200">
          <tbody>
            <tr><td class="py-2">Gross earned</td><td class="py-2 text-right font-semibold">₹{{ payslipLine.earned.toLocaleString('en-IN') }}</td></tr>
            <template v-if="payslipAdvanceItems.length">
              <tr v-for="adv in payslipAdvanceItems" :key="adv.advance_id">
                <td class="py-2 text-amber-700">Advance {{ adv.date }}<span v-if="adv.narration" class="text-slate-400"> · {{ adv.narration }}</span></td>
                <td class="py-2 text-right">− ₹{{ adv.amount.toLocaleString('en-IN') }}</td>
              </tr>
              <tr v-if="payslipAdvanceItems.length > 1">
                <td class="py-2 font-semibold text-amber-800">Total advance</td>
                <td class="py-2 text-right font-semibold">− ₹{{ payslipAdvanceItems.reduce((s, a) => s + a.amount, 0).toLocaleString('en-IN') }}</td>
              </tr>
            </template>
            <tr v-else-if="payslipLine.advance_deduction"><td class="py-2 text-amber-700">Advance deduction</td><td class="py-2 text-right">− ₹{{ payslipLine.advance_deduction.toLocaleString('en-IN') }}</td></tr>
            <tr v-if="advanceExceedsEarned(payslipLine)" class="text-rose-700">
              <td class="py-2 font-semibold">Advance exceeds salary</td>
              <td class="py-2 text-right font-semibold">₹{{ advanceOverEarnedAmount(payslipLine).toLocaleString('en-IN') }} (recovery)</td>
            </tr>
            <tr v-if="payslipLine.other_deduction"><td class="py-2">Other deduction</td><td class="py-2 text-right">− ₹{{ payslipLine.other_deduction.toLocaleString('en-IN') }}</td></tr>
            <tr class="border-t-2 border-navy font-bold text-base">
              <td class="py-3">Net pay</td>
              <td class="py-3 text-right" :class="payslipLine.net_pay < 0 ? 'text-rose-700' : 'text-emerald-800'">{{ formatPayrollMoney(payslipLine.net_pay) }}</td>
            </tr>
            <tr v-if="payslipLine.paid_amount"><td class="py-2 text-emerald-700">Paid</td><td class="py-2 text-right">₹{{ payslipLine.paid_amount.toLocaleString('en-IN') }}</td></tr>
            <tr v-if="lineBalanceDue(payslipLine) !== 0">
              <td class="py-2" :class="lineBalanceDue(payslipLine) < 0 ? 'text-rose-700' : 'text-amber-800'">
                {{ lineBalanceDue(payslipLine) < 0 ? 'Recovery due from staff' : 'Balance due' }}
              </td>
              <td class="py-2 text-right font-bold" :class="lineBalanceDue(payslipLine) < 0 ? 'text-rose-700' : 'text-amber-800'">
                {{ formatPayrollMoney(lineBalanceDue(payslipLine)) }}
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="payslipDayRows.length" class="mt-5 border-t border-slate-200 pt-3">
          <div class="text-sm font-semibold text-navy mb-2">Day-wise detail</div>
          <table class="w-full text-[11px]">
            <thead class="bg-slate-50 text-slate-500">
              <tr>
                <th class="text-left py-1 px-1">Date</th>
                <th class="text-left py-1 px-1">Sun/Hol</th>
                <th class="text-left py-1 px-1">Status</th>
                <th class="text-right py-1 px-1">Duty</th>
                <th class="text-right py-1 px-1">Off</th>
                <th class="text-right py-1 px-1">OT</th>
                <th class="text-right py-1 px-1">Paid</th>
                <th class="text-right py-1 px-1">₹</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in payslipDayRows" :key="row.dayKey" class="border-t border-slate-100">
                <td class="py-1 px-1">{{ row.dayKey }} {{ row.weekday }}</td>
                <td
                  class="py-1 px-1 font-semibold"
                  :class="row.sunHol === 'Holiday' ? 'text-violet-700' : row.sunHol === 'Sunday' ? 'text-indigo-700' : 'text-slate-400'"
                >
                  {{ row.sunHol }}
                </td>
                <td class="py-1 px-1">{{ row.status }}</td>
                <td class="py-1 px-1 text-right">{{ row.duty }}</td>
                <td class="py-1 px-1 text-right text-rose-600">{{ row.offUnpaid || '—' }}</td>
                <td class="py-1 px-1 text-right">{{ row.ot || '—' }}</td>
                <td class="py-1 px-1 text-right font-semibold">{{ row.paid }}</td>
                <td class="py-1 px-1 text-right">{{ row.dayPay ? `₹${row.dayPay.toLocaleString('en-IN')}` : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Staff modal -->
    <PpModal v-if="showStaffModal" :title="editingStaffId ? 'Edit Staff' : 'Add Staff'" @close="showStaffModal = false">
      <div class="space-y-3">
        <div>
          <label class="pp-label">Name *</label>
          <input v-model="staffForm.name" class="pp-input" />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Phone</label>
            <input v-model="staffForm.phone" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Designation</label>
            <input v-model="staffForm.designation" class="pp-input" />
          </div>
        </div>
        <div>
          <label class="pp-label">Pay type</label>
          <select v-model="staffForm.pay_type" class="pp-input">
            <option value="monthly">Monthly salary</option>
            <option value="daily_wage">Daily wage (monthly ÷ month days)</option>
          </select>
        </div>
        <div>
          <label class="pp-label">Working day</label>
          <select v-model.number="staffForm.duty_hours_per_day" class="pp-input">
            <option :value="8">8 hours — normal duty 8h</option>
            <option :value="12">12 hours — normal duty up to 12h</option>
          </select>
          <p class="text-xs text-slate-500 mt-1">
            On a 12-hour day, up to 12 hours is normal duty, not overtime. Fewer hours are off-duty. Enter hours above 12 in the OT box.
          </p>
        </div>
        <div>
          <label class="pp-label">{{ staffForm.pay_type === 'daily_wage' ? 'Monthly equivalent (÷ month days)' : 'Monthly salary' }} ₹</label>
          <input v-model.number="staffForm.monthly_amount" type="number" min="0" class="pp-input" />
          <p v-if="staffForm.monthly_amount > 0" class="text-xs text-emerald-700 mt-1">
            Daily ₹{{ wagePreview.daily_wage }} · Hourly ₹{{ wagePreview.hourly_wage }}
            ({{ staffDutyHours(staffForm) }}h day — OT and short duty use this rate)
          </p>
        </div>
        <div v-if="editingStaffId">
          <label class="pp-label">Salary effective from (month)</label>
          <input v-model="salaryEffectiveMonth" type="month" class="pp-input" />
          <p class="text-xs text-slate-500 mt-1">
            When salary changes, pick this month. Payroll uses the new amount from that month. Earlier months keep the previous salary.
          </p>
          <div v-if="editingStaffRecord() && staffSalaryHistory(editingStaffRecord()!).length" class="mt-3 rounded-lg border border-slate-200 p-3">
            <div class="text-xs font-semibold text-slate-600 mb-2">Salary history</div>
            <ul class="space-y-1 text-xs">
              <li
                v-for="h in staffSalaryHistory(editingStaffRecord()!)"
                :key="h.effective_period"
                class="flex justify-between gap-2"
              >
                <span>{{ h.effective_period === '0000-01' ? 'Initial' : periodLabel(h.effective_period) }}</span>
                <span class="font-semibold">₹{{ h.monthly_amount.toLocaleString('en-IN') }}</span>
              </li>
            </ul>
          </div>
        </div>
        <details class="text-sm">
          <summary class="cursor-pointer text-slate-500 font-semibold">Bank (for transfer)</summary>
          <div class="grid grid-cols-1 gap-2 mt-2">
            <input v-model="staffForm.acno" class="pp-input" placeholder="Account no" />
            <input v-model="staffForm.ifsc" class="pp-input uppercase" placeholder="IFSC" />
            <input v-model="staffForm.bank" class="pp-input" placeholder="Bank" />
            <input v-model="staffForm.acname" class="pp-input" placeholder="Account name" />
          </div>
        </details>
        <div>
          <label class="pp-label">Joining date</label>
          <input v-model="staffForm.joining_date" type="date" class="pp-input" />
          <p class="text-xs text-slate-500 mt-1">
            For a mid-month join, enter the joining date. Attendance before that day is blocked, and those days are deducted from monthly salary.
          </p>
        </div>
        <div>
          <label class="pp-label">Leaving date</label>
          <input v-model="staffForm.leaving_date" type="date" class="pp-input" />
          <p class="text-xs text-slate-500 mt-1">
            If the staff member has left, enter the last working day. They stay on payroll through that month and are hidden from the next month.
          </p>
        </div>
        <label v-if="!staffForm.leaving_date" class="flex items-center gap-2 text-sm">
          <input v-model="staffForm.is_active" type="checkbox" /> Active
        </label>
        <p v-else class="text-xs text-rose-600">
          Leaving date set — staff is inactive and will not appear in payroll after {{ staffForm.leaving_date.slice(0, 7) }}.
        </p>
        <div class="flex justify-end gap-2 pt-2">
          <button class="pp-btn pp-btn-ghost" @click="showStaffModal = false">Cancel</button>
          <button class="pp-btn pp-btn-primary" @click="saveStaff">Save</button>
        </div>
      </div>
    </PpModal>

    <PpModal
      v-if="showSalaryIncrementModal"
      :title="`Salary — ${incrementStaffName}`"
      @close="showSalaryIncrementModal = false"
    >
      <div class="space-y-3">
        <div>
          <label class="pp-label">Effective from (month)</label>
          <input v-model="incrementForm.effective_period" type="month" class="pp-input" />
          <p class="text-xs text-slate-500 mt-1">
            The new salary applies from this month, whether it is an increase or a decrease.
          </p>
        </div>
        <div>
          <label class="pp-label">New monthly salary ₹</label>
          <input v-model.number="incrementForm.monthly_amount" type="number" min="0" class="pp-input" />
        </div>
        <div>
          <label class="pp-label">Note (optional)</label>
          <input v-model="incrementForm.note" class="pp-input" placeholder="e.g. Annual increment" />
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button class="pp-btn pp-btn-ghost" @click="showSalaryIncrementModal = false">Cancel</button>
          <button class="pp-btn pp-btn-primary" @click="saveSalaryIncrement">Save</button>
        </div>
      </div>
    </PpModal>

    <!-- Day action menu (confirm before save) -->
    <PpModal
      v-if="showDayActionModal"
      :title="`${dayActionStaffName} — ${Number(dayActionDay)}`"
      @close="showDayActionModal = false"
    >
      <p class="text-xs text-slate-500 mb-3">What should be marked? Each option asks for confirmation.</p>
      <div class="grid grid-cols-1 gap-2">
        <template v-if="isSunday(selYear, selMonth, dayActionDay) || dayFor(dayActionStaffId, dayActionDay)?.kind === 'holiday'">
          <p class="text-xs text-indigo-800 bg-indigo-50 border border-indigo-100 rounded-lg px-2 py-1.5">
            Sunday or holiday — no normal duty. Mark rest, or enter OT only.
          </p>
          <button type="button" class="pp-btn pp-btn-ghost w-full justify-center border-indigo-200 text-indigo-800" @click="applyStaffDayPreset(isSunday(selYear, selMonth, dayActionDay) ? 'sunday' : 'holiday')">
            ☀ Rest (paid off)
          </button>
          <button type="button" class="pp-btn pp-btn-primary w-full justify-center" @click="openPartialFromActionMenu">
            ⏱ OT only…
          </button>
        </template>
        <template v-else>
          <button type="button" class="pp-btn pp-btn-primary w-full justify-center" @click="applyStaffDayPreset('full')">
            ✓ Present — {{ monthDutyHours(periodStaff.find((s) => s.id === dayActionStaffId) || null) }} hr duty
          </button>
          <button type="button" class="pp-btn pp-btn-ghost w-full justify-center border-rose-200 text-rose-700" @click="applyStaffDayPreset('absent')">
            ✗ Absent
          </button>
          <button type="button" class="pp-btn pp-btn-ghost w-full justify-center border-violet-200 text-violet-800" @click="applyStaffDayPreset('holiday')">
            🏭 Holiday (paid)
          </button>
          <button type="button" class="pp-btn pp-btn-ghost w-full justify-center border-indigo-200 text-indigo-800" @click="applyStaffDayPreset('sunday')">
            ☀ Weekly off (paid)
          </button>
          <button type="button" class="pp-btn pp-btn-ghost w-full justify-center" @click="openPartialFromActionMenu">
            ⏱ Partial duty / OT…
          </button>
        </template>
        <button type="button" class="pp-btn pp-btn-danger w-full justify-center !py-2" @click="applyStaffDayPreset('clear')">
          Clear this day
        </button>
      </div>
    </PpModal>

    <!-- Day attendance modal -->
    <PpModal
      v-if="showDayModal"
      :title="`${dayModalStaffName} — ${Number(dayModalDay)} ${periodLabel(period)}`"
      @close="showDayModal = false"
    >
      <div class="space-y-4">
        <p v-if="dayModalOtOnly" class="text-xs text-indigo-800 bg-indigo-50 border border-indigo-100 rounded-lg px-3 py-2">
          Sunday or holiday — normal duty is off. Enter OT only (rest pay + OT).
        </p>
        <div v-if="!dayModalOtOnly" class="flex flex-wrap gap-2">
          <button type="button" class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="applyDayPreset('full')">Full {{ dayModalDayHours }}h</button>
          <button type="button" class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="applyDayPreset('half')">Half {{ dayModalDayHours / 2 }}h</button>
          <button type="button" class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="applyDayPreset('absent')">Absent</button>
          <button type="button" class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="applyDayPreset('leave')">Leave (paid)</button>
        </div>

        <div v-if="!dayModalOtOnly">
          <label class="pp-label">Duty hours (0–{{ dayModalDayHours }})</label>
          <input
            v-model.number="dayForm.duty_hours"
            type="number"
            min="0"
            :max="dayModalDayHours"
            step="0.5"
            class="pp-input text-lg font-bold"
            placeholder="e.g. 6"
          />
          <p class="text-xs text-slate-500 mt-1">Normal duty is up to {{ dayModalDayHours }} hours. Less than that is off-duty. Enter extra hours in OT.</p>
        </div>

        <div
          v-if="!dayModalOtOnly && dayForm.duty_hours !== null && dayModalOffHours > 0"
          class="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2"
        >
          <div class="text-sm">
            <span class="text-slate-500">Off duty (auto):</span>
            <strong class="text-navy ml-1">{{ dayModalOffHours }} hr</strong>
            <span class="text-slate-400 text-xs ml-1">({{ dayModalDayHours }} − {{ dayForm.duty_hours }})</span>
          </div>
          <label class="flex items-center gap-3 cursor-pointer">
            <input v-model="dayForm.off_paid" type="checkbox" class="w-5 h-5" />
            <span class="text-sm">
              <strong>Off-duty hours paid</strong>
              <span class="block text-xs text-slate-500">Unchecked = unpaid (deducted from salary)</span>
            </span>
          </label>
        </div>

        <div>
          <label class="pp-label">{{ dayModalOtOnly ? 'OT hours (Sunday/Holiday)' : 'Overtime (OT) hours' }}</label>
          <input
            v-model.number="dayForm.ot_hours"
            type="number"
            min="0"
            step="0.5"
            class="pp-input"
            :placeholder="dayModalOtOnly ? 'OT only' : `Extra beyond a ${dayModalDayHours} hr day`"
          />
          <p class="text-xs text-emerald-700 mt-1">Overtime is always paid at the hourly rate.</p>
        </div>

        <div class="flex justify-between gap-2 pt-2">
          <button type="button" class="pp-btn pp-btn-danger !py-1.5" @click="clearDayModal">Clear day</button>
          <div class="flex gap-2">
            <button type="button" class="pp-btn pp-btn-ghost" @click="showDayModal = false">Cancel</button>
            <button type="button" class="pp-btn pp-btn-primary" @click="saveDayModal">Save</button>
          </div>
        </div>
      </div>
    </PpModal>

    <!-- Advance modal -->
    <PpModal v-if="showAdvanceModal" :title="editingAdvanceId ? 'Edit advance' : 'Record advance'" @close="showAdvanceModal = false">
      <div class="space-y-3">
        <div>
          <label class="pp-label">Staff *</label>
          <select v-model="advanceForm.staff_id" class="pp-input" :disabled="!!editingAdvanceId">
            <option v-for="s in periodStaff" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Date</label>
            <input v-model="advanceForm.date" type="date" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Adjust in salary month *</label>
            <input v-model="advanceForm.payroll_period" type="month" class="pp-input" />
          </div>
        </div>
        <p class="text-xs text-slate-500 -mt-1">
          Changing the date suggests a default month (dates 1–8 map to the previous month). You can change it. The advance is adjusted in that month’s salary.
        </p>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Amount ₹</label>
            <input v-model.number="advanceForm.amount" type="number" min="1" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">Mode</label>
            <select v-model="advanceForm.mode" class="pp-input">
              <option value="cash">Cash</option>
              <option value="transfer">Bank transfer</option>
            </select>
          </div>
        </div>
        <div>
          <label class="pp-label">Note</label>
          <input v-model="advanceForm.narration" class="pp-input" placeholder="Optional" />
        </div>
        <p class="text-xs text-slate-500">
          The advance is adjusted when you calculate the selected salary month.
        </p>
        <label class="flex items-center gap-2 text-sm">
          <input v-model="advanceForm.postVoucher" type="checkbox" />
          Post accounting voucher (Dr Staff Advances, Cr {{ advanceForm.mode === 'cash' ? 'Cash' : 'Bank' }})
        </label>
        <div class="flex justify-end gap-2">
          <button class="pp-btn pp-btn-ghost" @click="showAdvanceModal = false">Cancel</button>
          <button class="pp-btn pp-btn-primary" @click="saveAdvance">Save</button>
        </div>
      </div>
    </PpModal>

    <PpModal v-if="showStaffPayModal" title="Record salary payment" @close="showStaffPayModal = false">
      <div class="space-y-3">
        <p class="text-sm text-slate-600">Enter the amount you are paying now. The balance updates automatically.</p>
        <div>
          <label class="pp-label">Amount ₹</label>
          <input v-model.number="staffPayAmount" type="number" min="1" class="pp-input text-lg font-bold" />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Payment mode</label>
            <select v-model="paymentMode" class="pp-input">
              <option value="transfer">Bank transfer</option>
              <option value="cash">Cash</option>
            </select>
          </div>
          <div>
            <label class="pp-label">Payment date</label>
            <input v-model="paymentDate" type="date" class="pp-input" />
          </div>
        </div>
        <div class="flex justify-end gap-2">
          <button class="pp-btn pp-btn-ghost" @click="showStaffPayModal = false">Cancel</button>
          <button class="pp-btn pp-btn-primary" @click="confirmStaffPay">Save payment</button>
        </div>
      </div>
    </PpModal>
  </div>
</template>

<style scoped>
@media print {
  body * { visibility: hidden; }
  #payslip-print, #payslip-print * { visibility: visible; }
  #payslip-print { position: absolute; left: 0; top: 0; width: 100%; }
}
</style>
