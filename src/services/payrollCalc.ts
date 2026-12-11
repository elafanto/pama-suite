import type {
  AttendanceMark,
  DayAttendance,
  PayrollLine,
  Staff,
  StaffAdvance,
  StaffLinePayStatus,
  StaffPayType,
  PayrollAdvanceItem,
  PayrollRun,
  StaffSalaryEntry,
} from '@/types/models'

export const PAYROLL_HOURS_PER_DAY = 8
export const PAYROLL_LONG_DAY_HOURS = 12
export const MAX_STAFF = 50
/** Calendar-day wage model starts from this payroll month (YYYY-MM). */
export const PAYROLL_CALENDAR_WAGE_FROM = '2026-09'

export function ceilRupee(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.ceil(n)
}

export function periodCalendarDays(period: string): number {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return 30
  return daysInMonth(y, m)
}

/** Staff working day is 8h unless explicitly set to 12h. */
export function staffDutyHours(staff?: { duty_hours_per_day?: number | null } | null): 8 | 12 {
  return Number(staff?.duty_hours_per_day) === PAYROLL_LONG_DAY_HOURS ? 12 : 8
}

/** Monthly ÷ calendar days → daily; daily ÷ working-day hours → hourly. Both ceil to ₹. */
export function deriveWageRates(
  monthlyAmount: number,
  calendarDays: number,
  hoursPerDay: number = PAYROLL_HOURS_PER_DAY,
): { daily_wage: number; hourly_wage: number } {
  const monthly = Math.max(0, Number(monthlyAmount) || 0)
  const days = Math.max(1, Math.floor(Number(calendarDays) || 30))
  const hours = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  const daily_wage = monthly > 0 ? ceilRupee(monthly / days) : 0
  const hourly_wage = daily_wage > 0 ? ceilRupee(daily_wage / hours) : 0
  return { daily_wage, hourly_wage }
}

/** Employee code from joining date: EMP-YYYYMMDD-NN (NN = same-day sequence). */
export function formatEmployeeCode(joiningDate: string, sequence: number): string {
  const digits = String(joiningDate || '').replace(/\D/g, '').slice(0, 8)
  const datePart = digits.length === 8 ? digits : '00000000'
  const seq = Math.max(1, Math.floor(Number(sequence) || 1))
  return `EMP-${datePart}-${String(seq).padStart(2, '0')}`
}

export function nextEmployeeSequence(
  existing: Array<Pick<Staff, 'employee_code'>>,
  joiningDate: string,
): number {
  const prefix = `EMP-${String(joiningDate || '').replace(/\D/g, '').slice(0, 8) || '00000000'}-`
  let max = 0
  for (const s of existing) {
    const code = String(s.employee_code || '')
    if (!code.startsWith(prefix)) continue
    const n = Number(code.slice(prefix.length))
    if (Number.isFinite(n) && n > max) max = n
  }
  return max + 1
}

export function allocateEmployeeCode(
  existing: Array<Pick<Staff, 'employee_code'>>,
  joiningDate: string,
): string {
  const date = (joiningDate || '').trim() || new Date().toISOString().slice(0, 10)
  return formatEmployeeCode(date, nextEmployeeSequence(existing, date))
}

/** Assign EMP-… codes to staff missing employee_code (stable by joining_date then name). */
export function backfillEmployeeCodes<T extends Pick<Staff, 'id' | 'name' | 'joining_date' | 'employee_code'>>(
  staff: T[],
): T[] {
  const sorted = [...staff].sort((a, b) => {
    const dj = String(a.joining_date || '').localeCompare(String(b.joining_date || ''))
    if (dj !== 0) return dj
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  })
  const assigned: Array<Pick<Staff, 'employee_code'>> = staff
    .filter((s) => s.employee_code)
    .map((s) => ({ employee_code: s.employee_code }))
  const out = new Map<string, string>()
  for (const s of sorted) {
    if (s.employee_code) {
      out.set(s.id, s.employee_code)
      continue
    }
    const code = allocateEmployeeCode(assigned, s.joining_date || '0000-00-00')
    assigned.push({ employee_code: code })
    out.set(s.id, code)
  }
  return staff.map((s) => (s.employee_code ? s : { ...s, employee_code: out.get(s.id) || s.employee_code }))
}

const SALARY_HISTORY_FALLBACK_PERIOD = '0000-01'

/** Ordered salary revisions; legacy staff without history get one synthetic entry. */
export function normalizeSalaryHistory(
  staff: Pick<Staff, 'monthly_amount' | 'salary_history'>,
): StaffSalaryEntry[] {
  const raw = (staff.salary_history ?? []).filter((e) => e.effective_period?.length >= 7)
  if (raw.length) {
    return [...raw].sort((a, b) => a.effective_period.localeCompare(b.effective_period))
  }
  const monthly = Math.max(0, Number(staff.monthly_amount) || 0)
  if (monthly > 0) {
    return [{ effective_period: SALARY_HISTORY_FALLBACK_PERIOD, monthly_amount: monthly }]
  }
  return []
}

/** Monthly salary effective for a payroll period (latest revision on or before that month). */
export function staffSalaryForPeriod(
  staff: Pick<Staff, 'monthly_amount' | 'salary_history'>,
  period: string,
): number {
  const p = period.slice(0, 7)
  const history = normalizeSalaryHistory(staff)
  let best: StaffSalaryEntry | undefined
  for (const entry of history) {
    if (entry.effective_period <= p) {
      if (!best || entry.effective_period > best.effective_period) best = entry
    }
  }
  if (best) return best.monthly_amount
  if (history.length) return history[0].monthly_amount
  return Math.max(0, Number(staff.monthly_amount) || 0)
}

/** Staff record with monthly/daily/hourly rates resolved for a payroll month. */
export function staffWithSalaryForPeriod(staff: Staff, period: string): Staff {
  const monthly_amount = staffSalaryForPeriod(staff, period)
  const rates = deriveWageRates(monthly_amount, periodCalendarDays(period), staffDutyHours(staff))
  return { ...staff, monthly_amount, daily_wage: rates.daily_wage, hourly_wage: rates.hourly_wage }
}

/**
 * Rebuild uses the line's saved day length and hourly wage.
 * A later change on the staff master must not reprice this month.
 * A new line (no saved wage / day) still uses the current staff rates.
 */
export function staffForPayrollRebuild(
  staff: Staff,
  period: string,
  existing?: Pick<PayrollLine, 'hourly_wage' | 'duty_hours_per_day'> | null,
): Staff {
  const rated = staffWithSalaryForPeriod(staff, period)
  if (!existing) return rated
  const savedDay = existing.duty_hours_per_day === 12 || existing.duty_hours_per_day === 8
    ? existing.duty_hours_per_day
    : undefined
  // No day snapshot on the line — keep using the current staff master.
  if (!savedDay) return rated
  const savedHourly = Number(existing.hourly_wage)
  const hourly = Number.isFinite(savedHourly)
    ? Math.max(0, savedHourly)
    : deriveWageRates(rated.monthly_amount, periodCalendarDays(period), savedDay).hourly_wage
  return {
    ...rated,
    duty_hours_per_day: savedDay,
    hourly_wage: hourly,
  }
}

/** Day length for attendance stamps: the line snapshot, else the staff master. */
export function lineDutyHours(
  line?: { duty_hours_per_day?: number | null } | null,
  staff?: { duty_hours_per_day?: number | null } | null,
): 8 | 12 {
  if (line?.duty_hours_per_day === 12 || line?.duty_hours_per_day === 8) return line.duty_hours_per_day
  return staffDutyHours(staff)
}

export function staffDisplayRates(
  staff: Pick<Staff, 'monthly_amount' | 'salary_history' | 'duty_hours_per_day'>,
  refPeriod = currentPeriod(),
): { monthly_amount: number; daily_wage: number; hourly_wage: number } {
  const monthly_amount = staffSalaryForPeriod(staff, refPeriod)
  return {
    monthly_amount,
    ...deriveWageRates(monthly_amount, periodCalendarDays(refPeriod), staffDutyHours(staff)),
  }
}

export function upsertSalaryHistoryEntry(
  history: StaffSalaryEntry[],
  entry: StaffSalaryEntry,
): StaffSalaryEntry[] {
  const period = entry.effective_period.slice(0, 7)
  const next = history.filter((e) => e.effective_period !== SALARY_HISTORY_FALLBACK_PERIOD)
  const idx = next.findIndex((e) => e.effective_period === period)
  const row: StaffSalaryEntry = {
    effective_period: period,
    monthly_amount: Math.max(0, Number(entry.monthly_amount) || 0),
    note: (entry.note || '').trim() || undefined,
  }
  if (idx >= 0) next[idx] = row
  else next.push(row)
  return next.sort((a, b) => a.effective_period.localeCompare(b.effective_period))
}

export function periodLabel(period: string): string {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return period
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
}

/** e.g. "Adjusted in salary of June 2026" */
export function advanceAdjustedInLabel(appliedPeriod: string): string {
  if (!appliedPeriod) return ''
  return `Adjusted in salary of ${periodLabel(appliedPeriod)}`
}

/** YYYY-MM from leaving_date, or null if not set. */
export function staffLeavingPeriod(leavingDate: string | undefined | null): string | null {
  if (!leavingDate || leavingDate.length < 7) return null
  return leavingDate.slice(0, 7)
}

/** YYYY-MM from joining_date, or null if not set. */
export function staffJoiningPeriod(joiningDate: string | undefined | null): string | null {
  if (!joiningDate || joiningDate.length < 7) return null
  return joiningDate.slice(0, 7)
}

/**
 * Staff appears in a payroll period if employed that month.
 * Joining month is included (from joining day); months before join are hidden.
 * Leaving month is included; from the next month they are hidden.
 */
export function isStaffInPeriod(
  staff: Pick<Staff, 'is_active' | 'joining_date' | 'leaving_date' | 'is_deleted'>,
  period: string,
): boolean {
  if (staff.is_deleted) return false
  const joinPeriod = staffJoiningPeriod(staff.joining_date)
  if (joinPeriod && period < joinPeriod) return false
  const leavePeriod = staffLeavingPeriod(staff.leaving_date)
  if (leavePeriod) return period <= leavePeriod
  return staff.is_active !== false
}

export function filterStaffForPeriod<T extends Pick<Staff, 'is_active' | 'joining_date' | 'leaving_date' | 'is_deleted'>>(
  staffList: T[],
  period: string,
): T[] {
  return staffList.filter((s) => isStaffInPeriod(s, period))
}

/** Full calendar date YYYY-MM-DD for a payroll day key. */
export function periodDayDate(year: number, month: number, dayKey: string): string {
  const y = Number(year)
  const m = Number(month)
  const d = String(dayKey || '').padStart(2, '0')
  if (!y || !m || !/^\d{2}$/.test(d)) return ''
  return `${y}-${String(m).padStart(2, '0')}-${d}`
}

function isValidIsoDate(value: string | undefined | null): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
}

/**
 * True when staff can work / mark attendance on this calendar day.
 * Days before joining_date and after leaving_date are excluded.
 * Invalid / missing joining-leaving dates = employed (no block).
 */
export function isStaffEmployedOnDay(
  staff: Pick<Staff, 'joining_date' | 'leaving_date'>,
  year: number,
  month: number,
  dayKey: string,
): boolean {
  const date = periodDayDate(year, month, dayKey)
  if (!date) return true
  const join = (staff.joining_date || '').trim()
  if (isValidIsoDate(join) && date < join) return false
  const leave = (staff.leaving_date || '').trim()
  if (isValidIsoDate(leave) && date > leave) return false
  return true
}

/** Drop attendance marks outside the joining–leaving window. */
export function filterDayHoursToEmployment(
  dayHours: Record<string, DayAttendance>,
  staff: Pick<Staff, 'joining_date' | 'leaving_date'>,
  year: number,
  month: number,
): Record<string, DayAttendance> {
  const out: Record<string, DayAttendance> = {}
  for (const [day, mark] of Object.entries(dayHours)) {
    if (isStaffEmployedOnDay(staff, year, month, day)) out[day] = mark
  }
  return out
}

/**
 * Calendar days outside employment (before join / after leave).
 * Monthly salary deducts these at calendar daily wage (Sundays included — they are paid days).
 */
export function unpaidDaysOutsideEmployment(
  staff: Pick<Staff, 'joining_date' | 'leaving_date'>,
  year: number,
  month: number,
): number {
  const dim = daysInMonth(year, month)
  let count = 0
  for (let d = 1; d <= dim; d++) {
    const key = String(d).padStart(2, '0')
    if (isStaffEmployedOnDay(staff, year, month, key)) continue
    count++
  }
  return count
}

export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

export function currentPeriod(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** Advances dated on or before this day belong to the previous payroll month. */
export const ADVANCE_SALARY_CUTOFF_DAY = 8

export function previousPayrollPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return period
  if (m <= 1) return `${y - 1}-12`
  return `${y}-${String(m - 1).padStart(2, '0')}`
}

export function nextPayrollPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return period
  if (m >= 12) return `${y + 1}-01`
  return `${y}-${String(m + 1).padStart(2, '0')}`
}

/**
 * Map advance date → salary month.
 * Day 1–8 → previous month; day 9+ → same calendar month.
 * Explicit payroll_period on the record still wins.
 */
export function advancePayrollPeriod(advance: Pick<StaffAdvance, 'date' | 'payroll_period'>): string {
  if (advance.payroll_period && advance.payroll_period.length >= 7) return advance.payroll_period.slice(0, 7)
  if (!advance.date || advance.date.length < 7) return ''
  const period = advance.date.slice(0, 7)
  if (advance.date.length < 10) return period
  const day = Number(advance.date.slice(8, 10))
  if (!Number.isFinite(day) || day <= 0) return period
  if (day <= ADVANCE_SALARY_CUTOFF_DAY) return previousPayrollPeriod(period)
  return period
}

type AdvanceCalcRow = Pick<StaffAdvance, 'id' | 'staff_id' | 'date' | 'payroll_period' | 'amount' | 'applied_period' | 'narration'>

/** Open advances for one staff in one payroll month only — no carry to next month. */
export function advancesForStaffInPeriod(
  advances: AdvanceCalcRow[],
  staffId: string,
  period: string,
) {
  return advances.filter(
    (a) => a.staff_id === staffId
      && advancePayrollPeriod(a) === period
      && !a.applied_period,
  )
}

export function advanceTotalForPeriod(
  advances: AdvanceCalcRow[],
  staffId: string,
  period: string,
): number {
  return advancesForStaffInPeriod(advances, staffId, period).reduce((s, a) => s + a.amount, 0)
}

/** Last calendar day of payroll month (YYYY-MM-DD). */
export function periodLastDate(period: string): string {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) return period
  const last = new Date(y, m, 0).getDate()
  return `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`
}

/**
 * Default advance date window for a salary month:
 * from that month's day 9 through next month's day 8 (cutoff inclusive).
 */
export function defaultAdvanceRangeForPeriod(period: string): { from: string; to: string } {
  const next = nextPayrollPeriod(period)
  return {
    from: `${period}-${String(ADVANCE_SALARY_CUTOFF_DAY + 1).padStart(2, '0')}`,
    to: `${next}-${String(ADVANCE_SALARY_CUTOFF_DAY).padStart(2, '0')}`,
  }
}

export function resolveRunAdvanceRange(
  run: Pick<PayrollRun, 'period' | 'advance_from' | 'advance_to'>,
): { advanceFrom: string; advanceTo: string } {
  const defaults = defaultAdvanceRangeForPeriod(run.period)
  return {
    advanceFrom: run.advance_from || defaults.from,
    advanceTo: run.advance_to || defaults.to,
  }
}

/** Unapplied advances in date range; includes same-month applied on re-calc. */
export function advancesInRange(
  advances: AdvanceCalcRow[],
  staffId: string,
  salaryPeriod: string,
  fromDate: string,
  toDate: string,
) {
  if (!fromDate || !toDate) return []
  return advances
    .filter((a) => {
      if (a.staff_id !== staffId || a.date < fromDate || a.date > toDate) return false
      if (!a.applied_period) return true
      return a.applied_period === salaryPeriod
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
}

export function advanceTotalInRange(
  advances: AdvanceCalcRow[],
  staffId: string,
  salaryPeriod: string,
  fromDate: string,
  toDate: string,
): number {
  return advancesInRange(advances, staffId, salaryPeriod, fromDate, toDate).reduce((s, a) => s + a.amount, 0)
}

export function buildAdvanceItemsInRange(
  advances: AdvanceCalcRow[],
  staffId: string,
  salaryPeriod: string,
  fromDate: string,
  toDate: string,
): PayrollAdvanceItem[] {
  return advancesInRange(advances, staffId, salaryPeriod, fromDate, toDate).map((a) => ({
    advance_id: a.id,
    date: a.date,
    amount: a.amount,
    narration: a.narration || '',
  }))
}

export function sumLinePayments(line: Pick<PayrollLine, 'payments' | 'paid_amount'>): number {
  if (line.payments?.length) return line.payments.reduce((s, p) => s + p.amount, 0)
  return Math.max(0, line.paid_amount || 0)
}

export function lineBalanceDue(line: Pick<PayrollLine, 'net_pay' | 'payments' | 'paid_amount'>): number {
  return line.net_pay - sumLinePayments(line)
}

export function advanceExceedsEarned(line: Pick<PayrollLine, 'earned' | 'advance_deduction'>): boolean {
  return (line.advance_deduction || 0) > (line.earned || 0)
}

export function advanceOverEarnedAmount(line: Pick<PayrollLine, 'earned' | 'advance_deduction'>): number {
  return Math.max(0, (line.advance_deduction || 0) - (line.earned || 0))
}

export function formatPayrollMoney(amount: number): string {
  const n = Math.round(Number(amount) || 0)
  if (n < 0) return `− ₹${Math.abs(n).toLocaleString('en-IN')}`
  return `₹${n.toLocaleString('en-IN')}`
}

export type AdvanceSortMode = 'date' | 'amount'

export function sortAdvanceItems<T extends { date: string; amount: number; advance_id?: string }>(
  items: T[],
  mode: AdvanceSortMode,
): T[] {
  const copy = [...items]
  if (mode === 'amount') {
    return copy.sort((a, b) => b.amount - a.amount || a.date.localeCompare(b.date))
  }
  return copy.sort(
    (a, b) => a.date.localeCompare(b.date) || (a.advance_id || '').localeCompare(b.advance_id || ''),
  )
}

export function sortStaffAdvances<T extends { date: string; amount: number; id: string }>(
  items: T[],
  mode: AdvanceSortMode,
): T[] {
  const copy = [...items]
  if (mode === 'amount') {
    return copy.sort((a, b) => b.amount - a.amount || a.date.localeCompare(b.date))
  }
  return copy.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
}

export function deriveLinePayStatus(line: Pick<PayrollLine, 'net_pay' | 'payments' | 'paid_amount'>): StaffLinePayStatus {
  const paid = sumLinePayments(line)
  // Zero / negative net with no cash payment is still editable (pending) — do not
  // treat as paid or attendance locks forever before hours are marked.
  if (line.net_pay <= 0) {
    if (paid <= 0) return 'pending'
    return 'partial'
  }
  if (paid <= 0) return 'pending'
  if (paid >= line.net_pay) return 'paid'
  return 'partial'
}

/** True when real money was recorded against the line (blocks attendance edits). */
export function lineHasRecordedPayment(line: Pick<PayrollLine, 'payments' | 'paid_amount' | 'pay_status'>): boolean {
  return sumLinePayments(line) > 0
}

/** Paid month and any line that already has money stay as saved. */
export function payrollLineRebuildAllowed(
  runStatus: string | undefined,
  line: Pick<PayrollLine, 'payments' | 'paid_amount' | 'pay_status'>,
): boolean {
  if (runStatus === 'paid') return false
  return !lineHasRecordedPayment(line)
}

export function normalizePayrollLine(line: PayrollLine, runStatus?: string): PayrollLine {
  const payments = line.payments ?? []
  const paidFromLegacy = runStatus === 'paid' && !payments.length && !line.paid_amount
    ? line.net_pay
    : Math.max(0, line.paid_amount || 0)
  const paid_amount = payments.length ? sumLinePayments({ payments, paid_amount: 0 }) : paidFromLegacy
  const normalized: PayrollLine = {
    ...line,
    payments,
    paid_amount,
    pay_status: line.pay_status || deriveLinePayStatus({ ...line, paid_amount, payments }),
    advance_items: line.advance_items ?? [],
  }
  normalized.pay_status = deriveLinePayStatus(normalized)
  return normalized
}

export function emptyDay(): DayAttendance {
  return { duty_hours: null, off_paid: false, ot_hours: 0, kind: undefined }
}

export function isSunday(year: number, month: number, dayKey: string): boolean {
  const day = Number(dayKey)
  if (!day) return false
  return new Date(year, month - 1, day).getDay() === 0
}

export function sundayDayKeys(year: number, month: number): string[] {
  const dim = daysInMonth(year, month)
  const keys: string[] = []
  for (let d = 1; d <= dim; d++) {
    const key = String(d).padStart(2, '0')
    if (isSunday(year, month, key)) keys.push(key)
  }
  return keys
}

/** Off-duty hours when duty is below the staff working day (8h or 12h). */
export function calcOffDutyHours(dutyHours: number | null, hoursPerDay: number = PAYROLL_HOURS_PER_DAY): number {
  if (dutyHours === null || dutyHours < 0) return 0
  const cap = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  const duty = Math.min(cap, dutyHours)
  return Math.max(0, cap - duty)
}

export type DayBulkPreset = 'full' | 'half' | 'absent' | 'leave' | 'holiday' | 'sunday'

export function dayFromPreset(preset: DayBulkPreset, hoursPerDay: number = PAYROLL_HOURS_PER_DAY): DayAttendance {
  const dayLen = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  if (preset === 'full') return { duty_hours: dayLen, off_paid: false, ot_hours: 0, kind: 'work' }
  if (preset === 'half') return { duty_hours: dayLen / 2, off_paid: false, ot_hours: 0, kind: 'work' }
  if (preset === 'absent') return { duty_hours: 0, off_paid: false, ot_hours: 0, kind: 'absent' }
  if (preset === 'holiday') return { duty_hours: 0, off_paid: true, ot_hours: 0, kind: 'holiday' }
  // Sunday weekly off is a paid calendar day (same as holiday when not working).
  if (preset === 'sunday') return { duty_hours: 0, off_paid: true, ot_hours: 0, kind: 'sunday' }
  return { duty_hours: 0, off_paid: true, ot_hours: 0, kind: 'leave' }
}

/** True when the day already has fed duty and/or OT hours. */
export function dayHasFedHours(day: DayAttendance | undefined | null): boolean {
  if (!day || day.duty_hours === null) return false
  const duty = Math.max(0, Number(day.duty_hours) || 0)
  const ot = Math.max(0, Number(day.ot_hours) || 0)
  return duty > 0 || ot > 0
}

/**
 * Apply holiday / Sunday (or other) preset without wiping already-fed duty / OT.
 * Rest stamp only lands on blank / zero-hour days.
 */
export function applyDayPresetPreservingHours(
  existing: DayAttendance | undefined,
  preset: DayBulkPreset,
): DayAttendance {
  const stamp = dayFromPreset(preset)
  if (!dayHasFedHours(existing)) return { ...stamp }

  const duty = Math.max(0, Number(existing!.duty_hours) || 0)
  const ot = Math.max(0, Number(existing!.ot_hours) || 0)
  const kind =
    preset === 'holiday' || preset === 'sunday'
      ? stamp.kind
      : existing!.kind || stamp.kind
  return {
    duty_hours: duty,
    ot_hours: ot,
    off_paid: duty === 0 ? true : !!existing!.off_paid,
    kind,
  }
}

/** Paid rest day (Sunday / holiday / leave) with no work hours fed. */
export function isPaidRestDay(day: DayAttendance | undefined): boolean {
  if (!day || day.duty_hours === null) return false
  const duty = Math.max(0, Number(day.duty_hours) || 0)
  const ot = Math.max(0, Number(day.ot_hours) || 0)
  if (duty > 0 || ot > 0) return false
  if (day.kind === 'holiday' || day.kind === 'sunday' || day.kind === 'leave') return true
  return duty === 0 && !!day.off_paid
}

/**
 * Duty is “poori” when every employed working day has a full duty day (8h or 12h).
 * Paid rest days (Sunday / holiday / leave) are skipped for this check.
 * Unmarked, absent, or partial duty → incomplete (informational only).
 */
export function hasCompleteWorkingDuty(
  dayHours: Record<string, DayAttendance>,
  year: number,
  month: number,
  staff?: Pick<Staff, 'joining_date' | 'leaving_date' | 'duty_hours_per_day'>,
): boolean {
  const dayLen = staffDutyHours(staff)
  const dim = daysInMonth(year, month)
  for (let d = 1; d <= dim; d++) {
    const key = String(d).padStart(2, '0')
    if (staff && !isStaffEmployedOnDay(staff, year, month, key)) continue
    const day = dayHours[key]
    if (isPaidRestDay(day)) continue
    if (!day || day.duty_hours === null) return false
    const duty = Math.max(0, Number(day.duty_hours) || 0)
    if (duty < dayLen) return false
  }
  return true
}

/** Day keys marked as factory/staff holiday in one or more attendance maps. */
export function collectHolidayDayKeys(
  dayHoursList: Array<Record<string, DayAttendance>>,
): string[] {
  const set = new Set<string>()
  for (const hours of dayHoursList) {
    for (const [key, day] of Object.entries(hours)) {
      if (day?.kind === 'holiday') set.add(String(key).padStart(2, '0'))
    }
  }
  return [...set].sort()
}

/**
 * Working days in the calendar month after removing Sundays and holidays.
 * Joining/leaving dates are ignored — always the full month.
 */
export function monthWorkingDayCount(
  year: number,
  month: number,
  holidayKeys: Iterable<string> = [],
): number {
  const dim = daysInMonth(year, month)
  const holidays = new Set([...holidayKeys].map((k) => String(k).padStart(2, '0')))
  let n = 0
  for (let d = 1; d <= dim; d++) {
    const key = String(d).padStart(2, '0')
    if (isSunday(year, month, key)) continue
    if (holidays.has(key)) continue
    n++
  }
  return n
}

/** Full-month expected duty hours = working days × staff day length (Sundays + holidays out). */
export function monthExpectedDutyHours(
  year: number,
  month: number,
  holidayKeys: Iterable<string> = [],
  hoursPerDay: number = PAYROLL_HOURS_PER_DAY,
): number {
  return monthWorkingDayCount(year, month, holidayKeys) * staffDutyHours({ duty_hours_per_day: hoursPerDay })
}

/** Sum of fed duty + OT hours (actual hours worked). */
export function sumActualDutyHours(dayHours: Record<string, DayAttendance>): number {
  let total = 0
  for (const day of Object.values(dayHours)) {
    if (!day || day.duty_hours === null) continue
    total += Math.max(0, Number(day.duty_hours) || 0)
    total += Math.max(0, Number(day.ot_hours) || 0)
  }
  return total
}

/** Legacy P/A/H/L → day_hours. */
export function markToDay(mark: AttendanceMark | '' | undefined): DayAttendance {
  if (mark === 'P') return dayFromPreset('full')
  if (mark === 'A') return dayFromPreset('absent')
  if (mark === 'H') return dayFromPreset('half')
  if (mark === 'L') return dayFromPreset('leave')
  return emptyDay()
}

export function migrateMarksToDayHours(
  marks: Record<string, AttendanceMark | ''> | undefined,
): Record<string, DayAttendance> {
  const out: Record<string, DayAttendance> = {}
  if (!marks) return out
  for (const [day, mark] of Object.entries(marks)) {
    if (mark) out[day] = markToDay(mark)
  }
  return out
}

export function normalizeDayHours(line: Pick<PayrollLine, 'day_hours' | 'attendance'>): Record<string, DayAttendance> {
  if (line.day_hours && Object.keys(line.day_hours).length > 0) return { ...line.day_hours }
  return migrateMarksToDayHours(line.attendance)
}

export interface DayHourBreakdown {
  paid: number
  unpaid: number
  duty: number
  off: number
  ot: number
}

export function breakdownDay(
  day: DayAttendance | undefined,
  opts?: { grantPaidOffs?: boolean; hoursPerDay?: number },
): DayHourBreakdown {
  if (!day || day.duty_hours === null) {
    return { paid: 0, unpaid: 0, duty: 0, off: 0, ot: 0 }
  }

  const dayLen = staffDutyHours({ duty_hours_per_day: opts?.hoursPerDay })
  const grantPaidOffs = opts?.grantPaidOffs !== false
  const dutyRaw = Math.max(0, Number(day.duty_hours) || 0)
  const dutyRegular = Math.min(dayLen, dutyRaw)
  const ot = Math.max(0, Number(day.ot_hours) || 0)
  const workedOnOff = dutyRaw > 0 || ot > 0

  // Weekly off: work on Sunday → full daily + OT. Rest day → paid only if duty complete.
  if (day.kind === 'sunday') {
    if (workedOnOff) {
      return {
        paid: dayLen + ot,
        unpaid: 0,
        duty: dutyRegular,
        off: dutyRegular === 0 ? dayLen : calcOffDutyHours(dutyRegular, dayLen),
        ot,
      }
    }
    if (!grantPaidOffs) {
      return {
        paid: 0,
        unpaid: dayLen,
        duty: 0,
        off: dayLen,
        ot: 0,
      }
    }
    return {
      paid: dayLen,
      unpaid: 0,
      duty: 0,
      off: dayLen,
      ot: 0,
    }
  }

  const off = calcOffDutyHours(dutyRegular, dayLen)
  const isRestOff =
    !workedOnOff && (day.kind === 'holiday' || day.kind === 'leave' || (dutyRegular === 0 && day.off_paid))
  if (isRestOff && !grantPaidOffs) {
    return {
      paid: 0,
      unpaid: dayLen,
      duty: 0,
      off: dayLen,
      ot: 0,
    }
  }

  const offPaid = day.off_paid ? off : 0
  const offUnpaid = day.off_paid ? 0 : off

  const paid = dutyRegular + offPaid + ot
  const unpaid = offUnpaid

  return { paid, unpaid, duty: dutyRegular, off, ot }
}

export function summarizeDayHours(
  dayHours: Record<string, DayAttendance>,
  daysInPeriod: number,
  opts?: { grantPaidOffs?: boolean; hoursPerDay?: number },
): {
  days_present: number
  days_half: number
  days_absent: number
  days_leave: number
  total_duty_hours: number
  total_off_unpaid_hours: number
  total_ot_hours: number
  total_paid_hours: number
} {
  const grantPaidOffs = opts?.grantPaidOffs !== false
  const dayLen = staffDutyHours({ duty_hours_per_day: opts?.hoursPerDay })
  let days_present = 0
  let days_half = 0
  let days_absent = 0
  let days_leave = 0
  let total_duty_hours = 0
  let total_off_unpaid_hours = 0
  let total_ot_hours = 0
  let total_paid_hours = 0

  for (let d = 1; d <= daysInPeriod; d++) {
    const key = String(d).padStart(2, '0')
    const day = dayHours[key]
    if (!day || day.duty_hours === null) continue

    const b = breakdownDay(day, { grantPaidOffs, hoursPerDay: dayLen })
    total_duty_hours += b.duty
    total_off_unpaid_hours += b.unpaid
    total_ot_hours += b.ot
    total_paid_hours += b.paid

    const isRest =
      day.kind === 'holiday' || day.kind === 'sunday' || (day.duty_hours === 0 && day.off_paid)
    if (isRest) {
      if (grantPaidOffs || dayHasFedHours(day)) days_leave++
      else days_absent++
    } else if (day.duty_hours === 0) days_absent++
    else if (day.duty_hours >= dayLen) days_present++
    else if (day.duty_hours >= dayLen / 2) days_half++
    else days_half++
  }

  return {
    days_present,
    days_half,
    days_absent,
    days_leave,
    total_duty_hours,
    total_off_unpaid_hours,
    total_ot_hours,
    total_paid_hours,
  }
}

export function calcEarnedFromHours(
  payType: StaffPayType,
  monthlyAmount: number,
  hourlyWage: number,
  summary: ReturnType<typeof summarizeDayHours>,
  calendarDays: number,
  hoursPerDay: number = PAYROLL_HOURS_PER_DAY,
): number {
  const hourly = Math.max(0, hourlyWage)
  const otPay = summary.total_ot_hours * hourly
  const days = Math.max(1, Math.floor(Number(calendarDays) || 30))

  if (payType === 'daily_wage') {
    return ceilRupee(summary.total_paid_hours * hourly)
  }

  const dayLen = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  // Monthly: fixed salary − full-day absences − partial unpaid off-duty + OT.
  // Absent days already contribute a full working day of unpaid hours; deduct those
  // only once via calendar daily wage (not again as hourly unpaid).
  const base = Math.max(0, Number(monthlyAmount) || 0)
  const daily = ceilRupee(base / days)
  const absentDeduction = summary.days_absent * daily
  const unpaidHoursExAbsent = Math.max(
    0,
    summary.total_off_unpaid_hours - summary.days_absent * dayLen,
  )
  const unpaidDeduction = unpaidHoursExAbsent * hourly
  return Math.max(0, ceilRupee(base - absentDeduction - unpaidDeduction + otPay))
}

/** Salary expense for one staff on one day (paid hours × hourly wage). */
export function calcDaySalaryExpense(
  staff: Pick<Staff, 'hourly_wage' | 'duty_hours_per_day'>,
  day: DayAttendance | undefined,
  opts?: { grantPaidOffs?: boolean },
): number {
  if (!day || day.duty_hours === null) return 0
  const hourly = Math.max(0, staff.hourly_wage)
  const grantPaidOffs = opts?.grantPaidOffs !== false
  const paidHours = breakdownDay(day, { grantPaidOffs, hoursPerDay: staffDutyHours(staff) }).paid
  if (paidHours <= 0) return 0
  return ceilRupee(paidHours * hourly)
}

/** Total salary expense for all staff on one calendar day. */
export function sumDaySalaryExpense(
  dayKey: string,
  staffList: Staff[],
  lines: PayrollLine[] | undefined,
): number {
  const lineByStaff = new Map((lines ?? []).map((l) => [l.staff_id, l]))
  let total = 0
  for (const staff of staffList) {
    const line = lineByStaff.get(staff.id)
    const dayHours = line ? normalizeDayHours(line) : {}
    total += calcDaySalaryExpense(staff, dayHours[dayKey], {
      grantPaidOffs: line?.grant_paid_offs !== false,
    })
  }
  return total
}

export function buildPayrollLine(
  staff: Staff,
  dayHoursInput: Record<string, DayAttendance> | undefined,
  legacyMarks: Record<string, AttendanceMark | ''> | undefined,
  year: number,
  month: number,
  advanceDeduction: number,
  otherDeduction: number,
  existing?: Pick<
    PayrollLine,
    'payments' | 'paid_amount' | 'pay_status' | 'payment_date' | 'payment_mode' | 'grant_paid_offs'
  >,
  advanceItems: PayrollAdvanceItem[] = [],
): PayrollLine {
  const dim = daysInMonth(year, month)
  const rawHours =
    dayHoursInput && Object.keys(dayHoursInput).length > 0
      ? { ...dayHoursInput }
      : migrateMarksToDayHours(legacyMarks)
  const day_hours = filterDayHoursToEmployment(rawHours, staff, year, month)

  const dayLen = staffDutyHours(staff)
  const holidayKeys = collectHolidayDayKeys([rawHours, day_hours])
  const expected_duty_hours = monthExpectedDutyHours(year, month, holidayKeys, dayLen)
  const actual_duty_hours = sumActualDutyHours(day_hours)

  const duty_complete = hasCompleteWorkingDuty(day_hours, year, month, staff)
  // Manual toggle (default ON). Not auto-gated by duty_complete.
  const grant_paid_offs = existing?.grant_paid_offs !== false
  const summary = summarizeDayHours(day_hours, dim, { grantPaidOffs: grant_paid_offs, hoursPerDay: dayLen })
  const outsideDays = unpaidDaysOutsideEmployment(staff, year, month)
  const summaryForPay =
    outsideDays > 0 && staff.pay_type === 'monthly'
      ? {
          ...summary,
          days_absent: summary.days_absent + outsideDays,
          total_off_unpaid_hours: summary.total_off_unpaid_hours + outsideDays * dayLen,
        }
      : summary
  const earned = calcEarnedFromHours(
    staff.pay_type,
    staff.monthly_amount,
    staff.hourly_wage,
    summaryForPay,
    dim,
    dayLen,
  )
  const adv = Math.max(0, advanceDeduction)
  const other = Math.min(Math.max(0, otherDeduction), Math.max(0, earned))
  const net = earned - adv - other
  const payments = existing?.payments ? [...existing.payments] : []
  const paid_amount = payments.length ? sumLinePayments({ payments, paid_amount: 0 }) : Math.max(0, existing?.paid_amount || 0)
  const cappedPaid = net > 0 ? Math.min(paid_amount, net) : 0
  const pay_status = deriveLinePayStatus({ net_pay: net, paid_amount: cappedPaid, payments })

  return {
    staff_id: staff.id,
    staff_name: staff.name,
    pay_type: staff.pay_type,
    monthly_amount: staff.monthly_amount,
    daily_wage: staff.daily_wage,
    hourly_wage: staff.hourly_wage,
    duty_hours_per_day: dayLen,
    day_hours,
    days_present: summary.days_present,
    days_half: summary.days_half,
    days_absent: summary.days_absent,
    days_leave: summary.days_leave,
    total_duty_hours: summary.total_duty_hours,
    total_off_unpaid_hours: summary.total_off_unpaid_hours,
    total_ot_hours: summary.total_ot_hours,
    total_paid_hours: summary.total_paid_hours,
    expected_duty_hours,
    actual_duty_hours,
    duty_complete,
    grant_paid_offs,
    earned,
    advance_deduction: adv,
    advance_items: advanceItems,
    other_deduction: other,
    net_pay: net,
    paid_amount: cappedPaid,
    pay_status,
    payments,
    payment_date: existing?.payment_date,
    payment_mode: existing?.payment_mode,
  }
}

export function sumPayrollLines(lines: PayrollLine[]) {
  return lines.reduce(
    (acc, l) => ({
      total_earned: acc.total_earned + l.earned,
      total_advance: acc.total_advance + l.advance_deduction,
      total_other: acc.total_other + l.other_deduction,
      total_net: acc.total_net + l.net_pay,
    }),
    { total_earned: 0, total_advance: 0, total_other: 0, total_net: 0 },
  )
}

/** Short label for attendance grid cell. */
export function dayCellLabel(day: DayAttendance | undefined, hoursPerDay: number = PAYROLL_HOURS_PER_DAY): string {
  const dayLen = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  if (!day || day.duty_hours === null) return '·'
  if (day.kind === 'holiday') return 'H'
  if (day.kind === 'sunday') return '☀'
  if (day.duty_hours >= dayLen && !day.ot_hours && !calcOffDutyHours(day.duty_hours, dayLen)) return String(dayLen)
  const off = calcOffDutyHours(day.duty_hours, dayLen)
  const parts: string[] = [String(day.duty_hours)]
  if (off > 0) parts.push(day.off_paid ? '✓' : '−')
  if (day.ot_hours > 0) parts.push(`+${day.ot_hours}`)
  return parts.join('')
}

export function dayCellClass(day: DayAttendance | undefined, hoursPerDay: number = PAYROLL_HOURS_PER_DAY): string {
  const dayLen = staffDutyHours({ duty_hours_per_day: hoursPerDay })
  if (!day || day.duty_hours === null) return 'bg-slate-100 text-slate-400'
  if (day.kind === 'holiday') return 'bg-violet-500 text-white'
  if (day.kind === 'sunday') return 'bg-indigo-400 text-white'
  if (day.duty_hours === 0 && day.off_paid) return 'bg-sky-500 text-white'
  if (day.duty_hours === 0) return 'bg-rose-500 text-white'
  if (day.duty_hours >= dayLen) return 'bg-emerald-500 text-white'
  if (day.off_paid) return 'bg-teal-500 text-white'
  return 'bg-amber-400 text-navy'
}
