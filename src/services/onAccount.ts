import type { Voucher } from '@/types/models'

export type OnAccountMode = 'customer' | 'vendor'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function onAccountRefId(mode: OnAccountMode, partyId: string) {
  return `${mode}:${partyId}`
}

export function parseOnAccountRef(refId?: string | null): { mode: OnAccountMode; partyId: string } | null {
  const match = String(refId || '').match(/^(customer|vendor):(.+)$/)
  if (!match?.[2]) return null
  return { mode: match[1] as OnAccountMode, partyId: match[2] }
}

export function isOnAccountVoucher(voucher: Pick<Voucher, 'ref_type' | 'is_deleted'>) {
  return voucher.ref_type === 'on_account' && !voucher.is_deleted
}

export function onAccountNarration(partyName: string, utr?: string, note?: string) {
  return [`On account — ${partyName}`, utr?.trim() ? `UTR ${utr.trim()}` : '', note?.trim() || '']
    .filter(Boolean)
    .join(' | ')
}

export function shortLedgerDate(iso: string) {
  const day = iso.slice(0, 10)
  const [year, month, date] = day.split('-')
  const monthName = MONTHS[Number(month) - 1]
  if (!year || !monthName || !date) return day
  return `${Number(date)} ${monthName}`
}

export function inr(amount: number) {
  return `₹${Math.abs(amount).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

export interface SettlementLine {
  date: string
  refNo: string
  amount: number
  remaining: number
  locked: boolean
  hold?: boolean
  /** Invoice or purchase id. Opening lines omit this. */
  billId?: string
  kind: 'opening' | 'bill'
}

/** Report only. Does not decide stored amt_paid. */
export function settlementHeadline(lines: SettlementLine[], advance: number) {
  const opening = lines.find((line) => line.kind === 'opening')
  const bills = lines.filter((line) => line.kind === 'bill')
  const covered = bills.filter((line) => line.remaining <= 0.01)
  const open = bills.filter((line) => line.remaining > 0.01)
  const parts: string[] = []

  if (opening && opening.remaining > 0.01) parts.push(`Opening ${inr(opening.remaining)} remaining`)
  else if (opening) parts.push('Opening is covered')

  const lastCovered = covered[covered.length - 1]
  const nextOpen = open[0]
  if (lastCovered && nextOpen) {
    parts.push(`Settled through ${shortLedgerDate(lastCovered.date)} (${lastCovered.refNo}). ${inr(nextOpen.remaining)} remaining on ${nextOpen.refNo}`)
  } else if (!nextOpen && lastCovered) {
    parts.push(`All bills settled through ${shortLedgerDate(lastCovered.date)} (${lastCovered.refNo})`)
  } else if (nextOpen && !lastCovered) {
    parts.push(`Open from ${nextOpen.refNo}. ${inr(nextOpen.remaining)} remaining`)
  }

  const held = bills.filter((line) => line.hold && line.remaining > 0.01)
  if (held.length) parts.push(`${held.map((line) => line.refNo).join(', ')} on hold. Excluded from allocation`)
  if (advance > 0.01) parts.push(`Advance ${inr(advance)}`)
  return parts.join('. ') || 'No bills yet.'
}
