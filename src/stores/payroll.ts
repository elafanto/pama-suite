import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { db } from '@/data/db'
import { createRepo } from '@/data/repo'
import { useFirmStore } from '@/stores/firm'
import { logActivity } from '@/services/activityLog'
import {
  MAX_STAFF,
  advancePayrollPeriod,
  advanceTotalForPeriod,
  advancesForStaffInPeriod,
  advancesInRange,
  advanceTotalInRange,
  buildAdvanceItemsInRange,
  buildPayrollLine,
  currentPeriod,
  applyDayPresetPreservingHours,
  dayFromPreset,
  defaultAdvanceRangeForPeriod,
  deriveLinePayStatus,
  allocateEmployeeCode,
  backfillEmployeeCodes,
  deriveWageRates,
  filterStaffForPeriod,
  filterDayHoursToEmployment,
  isStaffEmployedOnDay,
  isSunday,
  lineBalanceDue,
  lineDutyHours,
  lineHasRecordedPayment,
  normalizeDayHours,
  normalizePayrollLine,
  payrollLineRebuildAllowed,
  periodCalendarDays,
  periodLabel,
  periodLastDate,
  resolveRunAdvanceRange,
  staffDisplayRates,
  staffDutyHours,
  staffForPayrollRebuild,
  sumLinePayments,
  sumPayrollLines,
  upsertSalaryHistoryEntry,
} from '@/services/payrollCalc'
import { postAdvanceVoucher, postSalaryVoucher } from '@/services/payrollVoucher'
import { dedupeAllPayrollRuns, pickBestPayrollRun } from '@/services/payrollRuns'
import { syncPayrollToCloudIfReady } from '@/services/sync'
import type {
  AttendanceMark,
  DayAttendance,
  PayrollLine,
  PayrollPaymentMode,
  PayrollRun,
  PayrollRunStatus,
  Staff,
  StaffAdvance,
} from '@/types/models'

function normalizeRunLines(run: PayrollRun): PayrollLine[] {
  return run.lines.map((line) => normalizePayrollLine(line, run.status))
}

function deriveRunStatus(lines: PayrollLine[]): PayrollRunStatus {
  if (!lines.length) return 'draft'
  if (lines.every((l) => l.pay_status === 'paid')) return 'paid'
  if (lines.some((l) => l.pay_status === 'partial' || l.pay_status === 'paid')) return 'partial'
  return 'draft'
}

function resolveRunStatus(run: PayrollRun, lines: PayrollLine[]): PayrollRunStatus {
  const derived = deriveRunStatus(lines)
  if (derived === 'paid' || derived === 'partial') return derived
  if (run.status === 'finalized') return 'finalized'
  return derived
}

function preserveLinePayFields(line: PayrollLine) {
  return {
    payments: line.payments ?? [],
    paid_amount: line.paid_amount ?? 0,
    pay_status: line.pay_status,
    payment_date: line.payment_date,
    payment_mode: line.payment_mode,
    grant_paid_offs: line.grant_paid_offs,
  }
}

const staffRepo = createRepo<Staff>(db.staff)
const advanceRepo = createRepo<StaffAdvance>(db.staff_advances)
const runRepo = createRepo<PayrollRun>(db.payroll_runs)

export type NewStaff = Omit<Staff, 'id' | 'firm_id' | 'created_at' | 'updated_at' | 'is_deleted' | '_dirty' | 'daily_wage' | 'hourly_wage'>

export type CalculateRunOptions = {
  advanceFrom: string
  advanceTo: string
}

export const usePayrollStore = defineStore('payroll', () => {
  const staffList = ref<Staff[]>([])
  const advances = ref<StaffAdvance[]>([])
  const runs = ref<PayrollRun[]>([])
  const loaded = ref(false)

  const activeStaff = computed(() =>
    staffList.value.filter((s) => s.is_active && !s.leaving_date),
  )

  function staffForPeriod(period: string): Staff[] {
    return filterStaffForPeriod(staffList.value, period)
  }

  async function load() {
    const firm = useFirmStore()
    if (!firm.activeFirmId) return
    await dedupeAllPayrollRuns(firm.activeFirmId)
    const loadedStaff = (await staffRepo.all(firm.activeFirmId)).sort((a, b) => a.name.localeCompare(b.name))
    const withCodes = backfillEmployeeCodes(loadedStaff)
    for (const s of withCodes) {
      const prev = loadedStaff.find((x) => x.id === s.id)
      if (s.employee_code && prev && prev.employee_code !== s.employee_code) {
        await staffRepo.update(s.id, { employee_code: s.employee_code })
      }
    }
    staffList.value = withCodes.sort((a, b) =>
      String(a.employee_code || '').localeCompare(String(b.employee_code || '')) || a.name.localeCompare(b.name),
    )
    advances.value = await advanceRepo.all(firm.activeFirmId)
    runs.value = (await runRepo.all(firm.activeFirmId))
      .map((run) => {
        const lines = normalizeRunLines(run)
        return { ...run, lines, status: resolveRunStatus(run, lines) }
      })
      .sort((a, b) => b.period.localeCompare(a.period))
    loaded.value = true
  }

  function advancesForPeriod(staffId: string, period: string) {
    return advancesForStaffInPeriod(advances.value, staffId, period)
  }

  function periodAdvanceTotal(staffId: string, period: string): number {
    return advanceTotalForPeriod(advances.value, staffId, period)
  }

  function rangeAdvanceBundle(staffId: string, run: PayrollRun) {
    const { advanceFrom, advanceTo } = resolveRunAdvanceRange(run)
    const items = buildAdvanceItemsInRange(advances.value, staffId, run.period, advanceFrom, advanceTo)
    const total = advanceTotalInRange(advances.value, staffId, run.period, advanceFrom, advanceTo)
    return { items, total }
  }

  function buildLineForStaff(
    staff: Staff,
    run: PayrollRun,
    dayHours: Record<string, DayAttendance> | undefined,
    legacyMarks: Record<string, AttendanceMark | ''> | undefined,
    existing?: PayrollLine,
    applySalaryAdvances = false,
  ): PayrollLine {
    let items: PayrollLine['advance_items'] = []
    let total = 0

    if (applySalaryAdvances) {
      const bundle = rangeAdvanceBundle(staff.id, run)
      items = bundle.items
      total = bundle.total
    } else if (
      (run.status === 'finalized' || run.status === 'partial' || run.status === 'paid')
      && existing
    ) {
      items = existing.advance_items ?? []
      total = existing.advance_deduction ?? 0
    }

    return buildPayrollLine(
      staffForPayrollRebuild(staff, run.period, existing),
      dayHours,
      legacyMarks,
      run.year,
      run.month,
      total,
      existing?.other_deduction ?? 0,
      existing ? preserveLinePayFields(existing) : undefined,
      items,
    )
  }

  function openAdvancesForStaff(staffId: string) {
    return advances.value.filter((a) => a.staff_id === staffId && !a.applied_period)
  }

  function openAdvanceTotal(staffId: string): number {
    return openAdvancesForStaff(staffId).reduce((s, a) => s + a.amount, 0)
  }

  async function persistRunLines(run: PayrollRun, lines: PayrollLine[], status?: PayrollRunStatus) {
    const normalized = lines.map((line) => normalizePayrollLine(line))
    const totals = sumPayrollLines(normalized)
    await runRepo.update(run.id, {
      lines: normalized,
      ...totals,
      total_earned: totals.total_earned,
      total_advance: totals.total_advance,
      total_other: totals.total_other,
      total_net: totals.total_net,
      status: status ?? deriveRunStatus(normalized),
    })
    await load()
  }

  async function addStaff(data: NewStaff): Promise<Staff | { error: string }> {
    const firm = useFirmStore()
    if (staffList.value.filter((s) => !s.is_deleted).length >= MAX_STAFF) {
      return { error: `Maximum ${MAX_STAFF} staff allowed.` }
    }
    const leaving_date = (data.leaving_date || '').trim()
    const joining_date = (data.joining_date || '').trim()
    const salaryStartPeriod = (joining_date.slice(0, 7) || currentPeriod()).slice(0, 7)
    const rates = deriveWageRates(
      data.monthly_amount,
      periodCalendarDays(salaryStartPeriod),
      staffDutyHours(data),
    )
    const monthly = Math.max(0, Number(data.monthly_amount) || 0)
    const employee_code = (data.employee_code || '').trim()
      || allocateEmployeeCode(staffList.value, joining_date || new Date().toISOString().slice(0, 10))
    const rec = await staffRepo.create({
      ...data,
      firm_id: firm.activeFirmId,
      employee_code,
      monthly_amount: monthly,
      salary_history: [{ effective_period: salaryStartPeriod, monthly_amount: monthly }],
      daily_wage: rates.daily_wage,
      hourly_wage: rates.hourly_wage,
      joining_date,
      leaving_date,
      is_active: leaving_date ? false : data.is_active !== false,
    } as any)
    await logActivity(firm.activeFirmId, 'create', 'staff', rec.id, `Staff ${rec.name} added`)
    await load()
    // Mid-month joiners must appear on this month's attendance run immediately.
    try {
      await ensureRun(salaryStartPeriod)
      const nowPeriod = currentPeriod()
      if (nowPeriod !== salaryStartPeriod) await ensureRun(nowPeriod)
    } catch { /* run sync best-effort */ }
    void syncPayrollToCloudIfReady()
    return rec
  }

  async function updateStaff(id: string, patch: Partial<Staff>) {
    const existing = await staffRepo.get(id)
    if (!existing) return
    const leaving_date =
      patch.leaving_date !== undefined ? (patch.leaving_date || '').trim() : (existing.leaving_date || '')
    const joining_date =
      patch.joining_date !== undefined ? (patch.joining_date || '').trim() : (existing.joining_date || '')
    const is_active = leaving_date
      ? false
      : patch.is_active !== undefined
        ? patch.is_active
        : existing.is_active
    const { monthly_amount: _m, daily_wage: _d, hourly_wage: _h, salary_history: _h2, ...rest } = patch
    const joiningChanged = joining_date !== (existing.joining_date || '')
    let employee_code = (patch.employee_code !== undefined ? patch.employee_code : existing.employee_code) || ''
    if (!employee_code || joiningChanged) {
      const others = staffList.value.filter((s) => s.id !== id)
      employee_code = allocateEmployeeCode(others, joining_date || new Date().toISOString().slice(0, 10))
    }
    const merged = { ...existing, ...rest, joining_date, leaving_date, is_active, employee_code }
    const rates = staffDisplayRates(merged)
    await staffRepo.update(id, {
      ...rest,
      joining_date,
      leaving_date,
      is_active,
      employee_code,
      monthly_amount: rates.monthly_amount,
      daily_wage: rates.daily_wage,
      hourly_wage: rates.hourly_wage,
    })
    await load()
    try {
      const syncPeriod = (joining_date.slice(0, 7) || currentPeriod()).slice(0, 7)
      await ensureRun(syncPeriod)
      const nowPeriod = currentPeriod()
      if (nowPeriod !== syncPeriod) await ensureRun(nowPeriod)
    } catch { /* best-effort */ }
    void syncPayrollToCloudIfReady()
  }

  async function setStaffSalary(
    staffId: string,
    effectivePeriod: string,
    monthlyAmount: number,
    note = '',
  ): Promise<{ error?: string }> {
    const existing = await staffRepo.get(staffId)
    if (!existing) return { error: 'Staff not found' }
    const period = effectivePeriod.slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(period)) return { error: 'Invalid month' }
    const history = upsertSalaryHistoryEntry(existing.salary_history ?? [], {
      effective_period: period,
      monthly_amount: Math.max(0, Number(monthlyAmount) || 0),
      note,
    })
    const merged = { ...existing, salary_history: history }
    const rates = staffDisplayRates(merged)
    await staffRepo.update(staffId, {
      salary_history: history,
      monthly_amount: rates.monthly_amount,
      daily_wage: rates.daily_wage,
      hourly_wage: rates.hourly_wage,
    })
    const firm = useFirmStore()
    await logActivity(
      firm.activeFirmId,
      'update',
      'staff',
      staffId,
      `Salary ${periodLabel(period)}: ₹${rates.monthly_amount.toLocaleString('en-IN')}`,
    )
    await load()
    void syncPayrollToCloudIfReady()
    return {}
  }

  async function removeStaff(id: string) {
    const existing = await staffRepo.get(id)
    await staffRepo.remove(id)
    if (existing) {
      await logActivity(existing.firm_id, 'delete', 'staff', id, `Staff ${existing.name} removed`)
    }
    await load()
    void syncPayrollToCloudIfReady()
  }

  async function recordAdvance(data: {
    staff_id: string
    date: string
    amount: number
    mode: PayrollPaymentMode
    narration: string
    postVoucher: boolean
    payroll_period?: string
  }): Promise<StaffAdvance | { error: string }> {
    const firm = useFirmStore()
    const staff = staffList.value.find((s) => s.id === data.staff_id)
    if (!staff) return { error: 'Staff not found' }
    const amount = Math.max(0, Number(data.amount) || 0)
    if (amount <= 0) return { error: 'Amount required' }
    const payroll_period = (data.payroll_period || advancePayrollPeriod({ date: data.date })).slice(0, 7)

    const rec = await advanceRepo.create({
      firm_id: firm.activeFirmId,
      staff_id: staff.id,
      staff_name: staff.name,
      date: data.date,
      amount,
      mode: data.mode,
      narration: data.narration || '',
      payroll_period,
    } as any)

    if (data.postVoucher) {
      const voucherId = await postAdvanceVoucher(firm.activeFirmId, rec)
      await advanceRepo.update(rec.id, { voucher_id: voucherId })
    }

    await logActivity(firm.activeFirmId, 'create', 'staff_advance', rec.id, `Advance ₹${amount} — ${staff.name}`)
    await load()
    void syncPayrollToCloudIfReady()
    return (await advanceRepo.get(rec.id))!
  }

  async function updateAdvance(
    id: string,
    patch: Partial<Pick<StaffAdvance, 'date' | 'amount' | 'mode' | 'narration' | 'payroll_period'>>,
    postVoucher = false,
  ): Promise<{ ok: true } | { error: string }> {
    const firm = useFirmStore()
    const existing = await advanceRepo.get(id)
    if (!existing) return { error: 'Advance not found' }
    if (existing.applied_period) return { error: 'An adjusted advance cannot be edited' }

    const amount = patch.amount !== undefined ? Math.max(0, Number(patch.amount) || 0) : existing.amount
    if (amount <= 0) return { error: 'Amount required' }
    const date = patch.date ?? existing.date
    // Re-derive salary month from date (day ≤8 → previous month) unless explicitly overridden.
    const payroll_period = (patch.payroll_period || advancePayrollPeriod({ date })).slice(0, 7)

    const updated = await advanceRepo.update(id, { ...patch, amount, date, payroll_period })
    if (postVoucher && updated) {
      const voucherId = await postAdvanceVoucher(firm.activeFirmId, updated)
      await advanceRepo.update(id, { voucher_id: voucherId })
    }

    await logActivity(firm.activeFirmId, 'update', 'staff_advance', id, `Advance updated — ${existing.staff_name}`)
    await load()
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function removeAdvance(id: string): Promise<{ ok: true } | { error: string }> {
    const firm = useFirmStore()
    const existing = await advanceRepo.get(id)
    if (!existing) return { error: 'Advance not found' }
    if (existing.applied_period) return { error: 'An adjusted advance cannot be deleted' }

    await advanceRepo.remove(id)
    await logActivity(firm.activeFirmId, 'delete', 'staff_advance', id, `Advance removed — ${existing.staff_name}`)
    await load()
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function getRunForPeriod(period: string): Promise<PayrollRun | undefined> {
    const firm = useFirmStore()
    const matches = await db.payroll_runs
      .where('[firm_id+period]')
      .equals([firm.activeFirmId, period])
      .filter((r) => !r.is_deleted)
      .toArray()
    if (!matches.length) return undefined
    const run = pickBestPayrollRun(matches)
    const lines = normalizeRunLines(run)
    return { ...run, lines, status: resolveRunStatus(run, lines) }
  }

  async function syncRunStaff(run: PayrollRun): Promise<PayrollRun> {
    if (run.status === 'paid') return run
    const eligible = staffForPeriod(run.period)
    const eligibleIds = new Set(eligible.map((s) => s.id))
    const kept = run.lines.filter((l) => eligibleIds.has(l.staff_id))
    const missing = eligible.filter((s) => !kept.some((l) => l.staff_id === s.id))
    if (kept.length === run.lines.length && missing.length === 0) return run

    const lines: PayrollLine[] = [
      ...kept.map((line) => {
        if (!payrollLineRebuildAllowed(run.status, line)) return line
        const staff = eligible.find((s) => s.id === line.staff_id)
        if (!staff) return line
        return buildLineForStaff(staff, run, normalizeDayHours(line), line.attendance, line)
      }),
      ...missing.map((s) => buildLineForStaff(s, run, {}, undefined)),
    ]
    await persistRunLines(run, lines)
    return (await getRunForPeriod(run.period)) || run
  }

  async function ensureRun(period: string): Promise<PayrollRun> {
    const firm = useFirmStore()
    await dedupeAllPayrollRuns(firm.activeFirmId)
    const matches = await db.payroll_runs
      .where('[firm_id+period]')
      .equals([firm.activeFirmId, period])
      .filter((r) => !r.is_deleted)
      .toArray()
    const existing = matches.length ? pickBestPayrollRun(matches) : undefined
    if (existing) {
      const lines = normalizeRunLines(existing)
      return syncRunStaff({ ...existing, lines, status: resolveRunStatus(existing, lines) })
    }

    const [y, m] = period.split('-').map(Number)
    const range = defaultAdvanceRangeForPeriod(period)
    const payment_date = periodLastDate(period)
    const draftRun = {
      period,
      year: y,
      month: m,
      advance_from: range.from,
      advance_to: range.to,
      payment_date,
    } as PayrollRun
    const lines: PayrollLine[] = staffForPeriod(period).map((s) => buildLineForStaff(s, draftRun, {}, undefined))
    const totals = sumPayrollLines(lines)
    const rec = await runRepo.create({
      firm_id: firm.activeFirmId,
      period,
      year: y,
      month: m,
      lines,
      ...totals,
      total_earned: totals.total_earned,
      total_advance: totals.total_advance,
      total_other: totals.total_other,
      total_net: totals.total_net,
      status: 'draft',
      payment_mode: 'transfer',
      advance_from: range.from,
      advance_to: range.to,
      payment_date,
    } as any)
    await load()
    return rec
  }

  async function bulkMarkDays(
    period: string,
    days: string[],
    preset: 'full' | 'holiday' | 'sunday',
  ) {
    const run = await ensureRun(period)
    if (run.status === 'paid') return { error: 'Month already paid' }
    if (!days.length) return { error: 'Select at least one day' }

    const eligible = staffForPeriod(period)
    const staffById = new Map(eligible.map((s) => [s.id, s]))
    const preserveHours = preset === 'holiday' || preset === 'sunday'

    const lines = run.lines
      .filter((line) => staffById.has(line.staff_id))
      .map((line) => {
        if (!payrollLineRebuildAllowed(run.status, line)) return line
        const staff = staffById.get(line.staff_id)!
        const dayLen = lineDutyHours(line, staff)
        const day_hours = { ...normalizeDayHours(line) }
        for (const d of days) {
          if (!isStaffEmployedOnDay(staff, run.year, run.month, d)) continue
          // Present (full) never stamps normal duty on Sunday / already-holiday days.
          if (preset === 'full') {
            const existing = day_hours[d]
            if (isSunday(run.year, run.month, d) || existing?.kind === 'holiday' || existing?.kind === 'sunday') {
              continue
            }
          }
          day_hours[d] = preserveHours
            ? applyDayPresetPreservingHours(day_hours[d], preset)
            : { ...dayFromPreset(preset, dayLen) }
        }
        return buildLineForStaff(staff, run, day_hours, line.attendance, line)
      })

    for (const staff of eligible) {
      if (lines.some((l) => l.staff_id === staff.id)) continue
      const day_hours: Record<string, DayAttendance> = {}
      for (const d of days) {
        if (!isStaffEmployedOnDay(staff, run.year, run.month, d)) continue
        day_hours[d] = { ...dayFromPreset(preset, staffDutyHours(staff)) }
      }
      lines.push(buildLineForStaff(staff, run, day_hours, undefined))
    }

    await persistRunLines(run, lines)
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  /** Clear attendance marks for given days across all staff in the period. */
  async function bulkClearDays(period: string, days: string[]) {
    const run = await ensureRun(period)
    if (run.status === 'paid') return { error: 'Month already paid' }
    if (!days.length) return { error: 'Select at least one day' }

    const eligible = staffForPeriod(period)
    const staffById = new Map(eligible.map((s) => [s.id, s]))
    const daySet = new Set(days)

    const lines = run.lines
      .filter((line) => staffById.has(line.staff_id))
      .map((line) => {
        const staff = staffById.get(line.staff_id)!
        if (lineHasRecordedPayment(line)) return line
        const day_hours = { ...normalizeDayHours(line) }
        for (const d of daySet) {
          if (!isStaffEmployedOnDay(staff, run.year, run.month, d)) continue
          delete day_hours[d]
        }
        return buildLineForStaff(staff, run, day_hours, line.attendance, line)
      })

    await persistRunLines(run, lines)
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function updateRunLine(
    period: string,
    staffId: string,
    patch: Partial<Pick<PayrollLine, 'day_hours' | 'other_deduction' | 'grant_paid_offs'>>,
  ) {
    const run = await ensureRun(period)
    if (run.status === 'paid') return { error: 'Month already paid' }

    const eligible = staffForPeriod(period)
    const staff = eligible.find((s) => s.id === staffId)
    if (!staff) return { error: 'Staff not found or already left' }
    const eligibleIds = new Set(eligible.map((s) => s.id))

    const existingLine = run.lines.find((l) => l.staff_id === staffId)
    if (existingLine && lineHasRecordedPayment(existingLine) && patch.day_hours) {
      return { error: "This staff member's salary is paid — unlock pay first, then change attendance." }
    }

    const lines = run.lines
      .filter((line) => eligibleIds.has(line.staff_id))
      .map((line) => {
        if (line.staff_id !== staffId) return line
        if (lineHasRecordedPayment(line) && patch.day_hours) return line
        const day_hours = filterDayHoursToEmployment(
          patch.day_hours ?? normalizeDayHours(line),
          staff,
          run.year,
          run.month,
        )
        const other = patch.other_deduction ?? line.other_deduction
        const grant_paid_offs =
          patch.grant_paid_offs !== undefined ? patch.grant_paid_offs : line.grant_paid_offs
        return buildLineForStaff(staff, run, day_hours, line.attendance, {
          ...line,
          other_deduction: other,
          grant_paid_offs,
        })
      })

    // New staff added mid-month: ensureRun should sync them, but if the line
    // is still missing, append it so attendance saves instead of silently no-op.
    if (!lines.some((l) => l.staff_id === staffId)) {
      const day_hours = filterDayHoursToEmployment(
        patch.day_hours ?? {},
        staff,
        run.year,
        run.month,
      )
      lines.push(
        buildLineForStaff(staff, run, day_hours, undefined, {
          grant_paid_offs: patch.grant_paid_offs,
        } as PayrollLine),
      )
    }

    await persistRunLines(run, lines)
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  /** Set Sunday/holiday rest-pay flag for many staff at once. */
  async function setGrantPaidOffsBulk(period: string, grant: boolean) {
    const run = await ensureRun(period)
    if (run.status === 'paid') return { error: 'Month already paid' }
    const eligible = staffForPeriod(period)
    const staffById = new Map(eligible.map((s) => [s.id, s]))
    const lines = run.lines
      .filter((line) => staffById.has(line.staff_id))
      .map((line) => {
        const staff = staffById.get(line.staff_id)!
        if (lineHasRecordedPayment(line)) return line
        return buildLineForStaff(staff, run, normalizeDayHours(line), line.attendance, {
          ...line,
          grant_paid_offs: grant,
        })
      })
    await persistRunLines(run, lines)
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function syncRunAdvanceAppliedFlags(salaryPeriod: string, lines: PayrollLine[]) {
    const staffIds = new Set(lines.map((l) => l.staff_id))
    const toApplyIds = new Set<string>()
    for (const line of lines) {
      for (const item of line.advance_items || []) toApplyIds.add(item.advance_id)
    }

    for (const adv of advances.value) {
      if (!staffIds.has(adv.staff_id)) continue
      const shouldApply = toApplyIds.has(adv.id)
      const wasAppliedHere = adv.applied_period === salaryPeriod
      if (shouldApply && !wasAppliedHere) {
        await advanceRepo.update(adv.id, { applied_period: salaryPeriod })
      } else if (!shouldApply && wasAppliedHere) {
        await advanceRepo.update(adv.id, { applied_period: '' })
      }
    }
    await load()
  }

  async function recalculateRun(period: string, opts: CalculateRunOptions) {
    const run = await ensureRun(period)
    if (run.status === 'paid') return { error: 'Month already paid' }
    const { advanceFrom, advanceTo } = opts
    if (!advanceFrom?.trim() || !advanceTo?.trim()) return { error: 'Select the advance from and to dates' }
    if (advanceFrom > advanceTo) return { error: 'Advance from date must be before the to date' }

    await runRepo.update(run.id, { advance_from: advanceFrom, advance_to: advanceTo })
    await load()

    const fresh = await getRunForPeriod(period)
    if (!fresh) return { error: 'Payroll run not found' }
    const runForCalc = {
      ...fresh,
      advance_from: advanceFrom,
      advance_to: advanceTo,
      status: 'finalized' as const,
    }

    const lines = staffForPeriod(period).map((s) => {
      const existing = fresh.lines.find((l) => l.staff_id === s.id)
      if (existing && lineHasRecordedPayment(existing)) return existing
      return buildLineForStaff(
        s,
        runForCalc,
        existing ? normalizeDayHours(existing) : {},
        existing?.attendance,
        existing,
        true,
      )
    })
    await persistRunLines(fresh, lines, 'finalized')
    await syncRunAdvanceAppliedFlags(period, lines)
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function unlockStaffPay(period: string, staffId: string) {
    const firm = useFirmStore()
    const run = await getRunForPeriod(period)
    if (!run) return { error: 'Payroll run not found' }
    const line = run.lines.find((l) => l.staff_id === staffId)
    if (!line) return { error: 'Staff line not found' }
    if (!lineHasRecordedPayment(line) && line.pay_status !== 'paid') {
      return { error: 'This staff member has no payment record' }
    }

    const lines = run.lines.map((l) => {
      if (l.staff_id !== staffId) return l
      return normalizePayrollLine({
        ...l,
        payments: [],
        paid_amount: 0,
        payment_date: undefined,
        payment_mode: undefined,
        pay_status: 'pending',
      })
    })

    await persistRunLines(run, lines)
    await logActivity(
      firm.activeFirmId,
      'payroll',
      'payroll_run',
      run.id,
      `${line.staff_name} payment unlock — ${periodLabel(period)}`,
    )
    void syncPayrollToCloudIfReady()
    return { ok: true }
  }

  async function resetAdvanceAdjustments(salaryPeriod: string) {
    const firm = useFirmStore()
    if (!salaryPeriod?.trim()) return { error: 'Select a month' }

    const run = await getRunForPeriod(salaryPeriod)
    if (run?.status === 'paid') return { error: "This month's salary is paid — it cannot be reset" }

    const toReset = advances.value.filter((a) => a.applied_period === salaryPeriod)
    const runHasAdvances = run?.lines.some((l) => (l.advance_deduction || 0) > 0) ?? false
    if (!toReset.length && !runHasAdvances) {
      return { error: 'No adjusted advances were found for this month' }
    }

    for (const adv of toReset) {
      await advanceRepo.update(adv.id, { applied_period: '' })
    }

    if (run) {
      const draftRun = { ...run, status: 'draft' as const }
      const staffById = new Map(staffForPeriod(salaryPeriod).map((s) => [s.id, s]))
      const lines = run.lines.map((line) => {
        if (lineHasRecordedPayment(line)) return line
        const staff = staffById.get(line.staff_id)
        if (!staff) return line
        return buildLineForStaff(
          staff,
          draftRun,
          normalizeDayHours(line),
          line.attendance,
          { ...line, other_deduction: line.other_deduction },
        )
      })
      await persistRunLines(run, lines, 'draft')
    }

    await logActivity(
      firm.activeFirmId,
      'update',
      'payroll_run',
      run?.id || salaryPeriod,
      `Advance adjustments reset — ${periodLabel(salaryPeriod)}`,
    )
    await load()
    void syncPayrollToCloudIfReady()
    return { ok: true, count: toReset.length }
  }

  async function markRangeAdvancesApplied(
    staffId: string,
    salaryPeriod: string,
    advanceFrom: string,
    advanceTo: string,
    amount: number,
  ) {
    const open = advancesInRange(advances.value, staffId, salaryPeriod, advanceFrom, advanceTo)
    let remaining = amount
    for (const adv of open) {
      if (remaining <= 0) break
      await advanceRepo.update(adv.id, { applied_period: salaryPeriod })
      remaining -= adv.amount
    }
  }

  async function payStaffLine(
    period: string,
    staffId: string,
    amount: number,
    paymentMode: PayrollPaymentMode,
    paymentDate: string,
  ) {
    const firm = useFirmStore()
    const run = await ensureRun(period)
    const line = run.lines.find((l) => l.staff_id === staffId)
    if (!line) return { error: 'Staff line not found' }
    if (line.pay_status === 'paid') return { error: 'Already fully paid' }

    const balance = lineBalanceDue(line)
    if (balance <= 0) {
      return { error: line.net_pay < 0 ? 'Advance exceeds salary — nothing to pay; recovery is due' : 'Nothing to pay' }
    }
    const payAmt = Math.min(Math.max(0, Number(amount) || 0), balance)
    if (payAmt <= 0) return { error: 'Enter payment amount' }

    const payments = [...(line.payments || []), { date: paymentDate, amount: payAmt, mode: paymentMode }]
    const paid_amount = sumLinePayments({ payments, paid_amount: 0 })
    const pay_status = deriveLinePayStatus({ ...line, payments, paid_amount })

    const lines = run.lines.map((l) => {
      if (l.staff_id !== staffId) return l
      return normalizePayrollLine({
        ...l,
        payments,
        paid_amount,
        pay_status,
        payment_date: paymentDate,
        payment_mode: paymentMode,
      })
    })

    if (pay_status === 'paid' && line.advance_deduction > 0) {
      const { advanceFrom, advanceTo } = resolveRunAdvanceRange(run)
      await markRangeAdvancesApplied(staffId, period, advanceFrom, advanceTo, line.advance_deduction)
    }

    await persistRunLines(run, lines)

    await logActivity(
      firm.activeFirmId,
      'payroll',
      'payroll_run',
      run.id,
      `${line.staff_name} paid ₹${payAmt} — ${periodLabel(period)}`,
    )
    void syncPayrollToCloudIfReady()
    return { ok: true, paid: payAmt, balance: Math.max(0, line.net_pay - paid_amount) }
  }

  async function payRun(period: string, paymentMode: PayrollPaymentMode, paymentDate: string) {
    const firm = useFirmStore()
    const run = await getRunForPeriod(period)
    if (!run) return { error: 'No payroll run for this month' }
    if (run.status === 'paid') return { error: 'Already paid' }
    if (run.total_net <= 0 && run.total_earned <= 0) return { error: 'Nothing to pay' }

    for (const line of run.lines) {
      const balance = lineBalanceDue(line)
      if (balance <= 0) continue
      const res = await payStaffLine(period, line.staff_id, balance, paymentMode, paymentDate)
      if ('error' in res) return res
    }

    const fresh = await getRunForPeriod(period)
    if (!fresh) return { error: 'Run missing after pay' }

    const voucherId = await postSalaryVoucher(
      firm.activeFirmId,
      fresh.id,
      period,
      paymentDate,
      paymentMode,
      {
        earned: fresh.total_earned,
        advance: fresh.total_advance,
        other: fresh.total_other,
        net: fresh.total_net,
      },
    )

    await runRepo.update(fresh.id, {
      status: 'paid',
      payment_mode: paymentMode,
      payment_date: paymentDate,
      voucher_id: voucherId,
      paid_at: new Date().toISOString(),
    })

    await logActivity(
      firm.activeFirmId,
      'payroll',
      'payroll_run',
      fresh.id,
      `Salary paid ${periodLabel(period)} — ₹${fresh.total_net}`,
    )
    await load()
    void syncPayrollToCloudIfReady()
    return { ok: true, voucherId }
  }

  return {
    staffList,
    activeStaff,
    staffForPeriod,
    advances,
    runs,
    loaded,
    load,
    addStaff,
    updateStaff,
    setStaffSalary,
    removeStaff,
    recordAdvance,
    updateAdvance,
    removeAdvance,
    advancesForPeriod,
    periodAdvanceTotal,
    openAdvancesForStaff,
    openAdvanceTotal,
    getRunForPeriod,
    ensureRun,
    bulkMarkDays,
    bulkClearDays,
    updateRunLine,
    setGrantPaidOffsBulk,
    rangeAdvanceBundle,
    recalculateRun,
    resetAdvanceAdjustments,
    payStaffLine,
    unlockStaffPay,
    payRun,
    currentPeriod,
  }
})
