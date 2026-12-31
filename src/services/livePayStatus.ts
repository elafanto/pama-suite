import { buildPartyLedger, type PartySettlement } from '@/services/partyLedger'
import type { SettlementLine } from '@/services/onAccount'
import type { Invoice, Party, PartyAdvance, Purchase, Voucher } from '@/types/models'

export type LivePayStatus = 'PAID' | 'PARTIAL' | 'UNPAID' | 'HOLD'

export interface LiveBillPay {
  paid: number
  remaining: number
  status: LivePayStatus
  amount: number
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

export function liveCustomerSettlements(opts: {
  firmId: string
  invoices: Invoice[]
  purchases?: Purchase[]
  vouchers?: Voucher[]
  advances?: PartyAdvance[]
  parties?: Party[]
  lockedSalesMonths?: string[]
  omitInvoiceId?: string
  omitVoucherId?: string
}): PartySettlement[] {
  const invoices = opts.omitInvoiceId
    ? opts.invoices.filter((inv) => inv.id !== opts.omitInvoiceId)
    : opts.invoices
  const vouchers = (opts.vouchers || []).filter((voucher) => voucher.id !== opts.omitVoucherId)
  return buildPartyLedger(
    invoices,
    opts.purchases || [],
    { firmId: opts.firmId, mode: 'customer' },
    vouchers,
    opts.advances || [],
    { parties: opts.parties, lockedSalesMonths: opts.lockedSalesMonths },
  ).settlements
}

export function livePayMap(settlements: PartySettlement[]): Map<string, LiveBillPay> {
  const map = new Map<string, LiveBillPay>()
  for (const settlement of settlements) {
    if (settlement.mode !== 'customer') continue
    for (const line of settlement.lines) {
      if (line.kind !== 'bill' || !line.billId) continue
      const remaining = round2(line.remaining)
      const amount = round2(line.amount)
      const paid = round2(Math.max(0, amount - remaining))
      const status: LivePayStatus = line.hold
        ? 'HOLD'
        : remaining <= 0.01
          ? 'PAID'
          : paid > 0.01
            ? 'PARTIAL'
            : 'UNPAID'
      map.set(line.billId, { paid, remaining, status, amount })
    }
  }
  return map
}

function inr(n: number) {
  return `₹${round2(n).toLocaleString('en-IN')}`
}

/** What moves when a receipt is deleted or a bill drops out of FIFO. */
export function fifoShiftText(before: PartySettlement | undefined, after: PartySettlement | undefined): string {
  const beforeLines = before?.lines || []
  const afterLines = after?.lines || []
  const afterById = new Map(afterLines.filter((line) => line.billId).map((line) => [line.billId as string, line]))
  const bits: string[] = []
  for (const line of beforeLines) {
    if (line.kind !== 'bill' || !line.billId) continue
    const next = afterById.get(line.billId)
    if (!next) continue
    const grew = round2(next.remaining - line.remaining)
    const fell = round2(line.remaining - next.remaining)
    if (grew > 0.5) bits.push(`${inr(grew)} will reopen on ${line.refNo}`)
    if (fell > 0.5) bits.push(`${inr(fell)} more will be applied to ${line.refNo}`)
  }
  const advanceGrew = round2((after?.advance || 0) - (before?.advance || 0))
  if (advanceGrew > 0.5) bits.push(`${inr(advanceGrew)} will become an advance`)
  return bits.slice(0, 4).join('. ')
}

export function settlementForParty(settlements: PartySettlement[], partyId: string | null | undefined): PartySettlement | undefined {
  if (!partyId) return settlements.find((row) => row.mode === 'customer')
  return settlements.find((row) => row.partyId === partyId && row.mode === 'customer')
    || settlements.find((row) => row.partyId === partyId)
}

export type { SettlementLine }
