import type { Invoice } from '@/types/models'
import { filterSalesInvoices } from '@/services/salesPurchaseReport'

export type SalesGrain = 'day' | 'week' | 'month' | 'year'

export interface ComparePoint {
  label: string
  current: number
  previous: number
  /** Current slot has not started yet. Kept out of the headline total. */
  future?: boolean
}

export interface SalesCompare {
  grain: SalesGrain
  title: string
  currentName: string
  previousName: string
  currentTotal: number
  previousTotal: number
  delta: number
  /** Null when the previous total is 0 and this total is not. */
  deltaPct: number | null
  points: ComparePoint[]
  grouped: boolean
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const FY_MONTHS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3]

function round2(n: number) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function addDays(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}

function ymd(d: Date) {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

function mondayOf(d: Date) {
  const day = startOfDay(d)
  const weekday = day.getDay()
  const diff = weekday === 0 ? -6 : 1 - weekday
  return addDays(day, diff)
}

function monthStart(y: number, m: number) {
  return new Date(y, m - 1, 1)
}

function fyStartYear(d: Date) {
  return d.getMonth() + 1 >= 4 ? d.getFullYear() : d.getFullYear() - 1
}

function dayTotals(invoices: Invoice[], firmId: string) {
  const map = new Map<string, number>()
  for (const inv of filterSalesInvoices(invoices, firmId)) {
    const key = (inv.date || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue
    map.set(key, round2((map.get(key) || 0) + (inv.grand_total || 0)))
  }
  return map
}

function sumRange(map: Map<string, number>, from: string, to: string) {
  let total = 0
  for (const [key, value] of map) {
    if (key >= from && key <= to) total += value
  }
  return round2(total)
}

function headline(current: number, previous: number) {
  const delta = round2(current - previous)
  const deltaPct = previous === 0 ? (current === 0 ? 0 : null) : round2((delta / previous) * 100)
  return { currentTotal: current, previousTotal: previous, delta, deltaPct }
}

function sumPoints(points: ComparePoint[], onlyElapsed: boolean) {
  const rows = onlyElapsed ? points.filter((p) => !p.future) : points
  return {
    current: round2(rows.reduce((s, p) => s + p.current, 0)),
    previous: round2(rows.reduce((s, p) => s + p.previous, 0)),
  }
}

export function buildSalesCompare(
  invoices: Invoice[],
  firmId: string,
  grain: SalesGrain,
  ref = new Date(),
): SalesCompare {
  const today = startOfDay(ref)
  const map = dayTotals(invoices, firmId)

  if (grain === 'day') {
    const monday = mondayOf(today)
    const points = WEEKDAYS.map((label, index) => {
      const currentDay = addDays(monday, index)
      const previousDay = addDays(currentDay, -7)
      return {
        label,
        current: map.get(ymd(currentDay)) || 0,
        previous: map.get(ymd(previousDay)) || 0,
        future: currentDay.getTime() > today.getTime(),
      }
    })
    const totals = sumPoints(points, true)
    return {
      grain,
      title: "This week's days compared with the same days last week",
      currentName: 'This week',
      previousName: 'Last week',
      ...headline(totals.current, totals.previous),
      points,
      grouped: true,
    }
  }

  if (grain === 'week') {
    const thisMonday = mondayOf(today)
    const points: ComparePoint[] = []
    for (let ago = 7; ago >= 0; ago--) {
      const start = addDays(thisMonday, -7 * ago)
      const end = addDays(start, 6)
      const prevStart = addDays(start, -364)
      const elapsedEnd = end.getTime() > today.getTime() ? today : end
      const span = Math.round((elapsedEnd.getTime() - start.getTime()) / 86400000)
      const prevElapsedEnd = addDays(prevStart, span)
      points.push({
        label: `${start.getDate()} ${MONTHS[start.getMonth()]}`,
        current: sumRange(map, ymd(start), ymd(elapsedEnd)),
        previous: sumRange(map, ymd(prevStart), ymd(prevElapsedEnd)),
        future: start.getTime() > today.getTime(),
      })
    }
    const totals = sumPoints(points, true)
    return {
      grain,
      title: 'Last 8 weeks. The lighter bar is the same week last year',
      currentName: 'This year',
      previousName: 'Last year',
      ...headline(totals.current, totals.previous),
      points,
      grouped: true,
    }
  }

  if (grain === 'month') {
    const startYear = fyStartYear(today)
    const points = FY_MONTHS.map((month) => {
      const year = month >= 4 ? startYear : startYear + 1
      const prevYear = year - 1
      const start = monthStart(year, month)
      const prevStart = monthStart(prevYear, month)
      const end = new Date(year, month, 0)
      const prevEnd = new Date(prevYear, month, 0)
      const currentMonth = start.getFullYear() === today.getFullYear() && start.getMonth() === today.getMonth()
      const currentEnd = currentMonth ? today : end
      const prevDay = Math.min(today.getDate(), prevEnd.getDate())
      const previousEnd = currentMonth ? new Date(prevYear, month - 1, prevDay) : prevEnd
      return {
        label: MONTHS[month - 1],
        current: start.getTime() > today.getTime() ? 0 : sumRange(map, ymd(start), ymd(currentEnd)),
        previous: sumRange(map, ymd(prevStart), ymd(previousEnd)),
        future: start.getTime() > today.getTime(),
      }
    })
    const totals = sumPoints(points, true)
    return {
      grain,
      title: `FY ${startYear}-${String(startYear + 1).slice(-2)} vs previous FY. Difference covers only months elapsed so far`,
      currentName: 'This FY',
      previousName: 'Previous FY',
      ...headline(totals.current, totals.previous),
      points,
      grouped: true,
    }
  }

  const startYear = fyStartYear(today)
  const points: ComparePoint[] = []
  for (let year = startYear - 5; year <= startYear; year++) {
    const from = ymd(new Date(year, 3, 1))
    const to = ymd(new Date(year + 1, 2, 31))
    const prevFrom = ymd(new Date(year - 1, 3, 1))
    const prevTo = ymd(new Date(year - 1 + 1, 2, 31))
    points.push({
      label: `${String(year).slice(-2)}-${String(year + 1).slice(-2)}`,
      current: sumRange(map, from, to),
      previous: sumRange(map, prevFrom, prevTo),
    })
  }
  const elapsedEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const previousSameDay = new Date(elapsedEnd.getFullYear() - 1, elapsedEnd.getMonth(), elapsedEnd.getDate())
  const currentElapsed = sumRange(map, ymd(new Date(startYear, 3, 1)), ymd(elapsedEnd))
  const previousElapsed = sumRange(map, ymd(new Date(startYear - 1, 3, 1)), ymd(previousSameDay))
  return {
    grain,
    title: 'Each bar is a full financial year. The figure above is this year to date vs the same days last year',
    currentName: 'This FY to date',
    previousName: 'Previous FY, same days',
    ...headline(currentElapsed, previousElapsed),
    points,
    grouped: false,
  }
}
