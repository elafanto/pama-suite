/**
 * Invoice Terms & Conditions — firm template + per-party payment days.
 */

export const DEFAULT_INVOICE_TERMS = [
  '1. Payment is due within {{payment_days}} days from the date of invoice.',
  '   Late payment will attract interest @ 1.5% per month from the due date.',
  '',
  '2. Any discrepancy, shortage or quality issue must be reported in writing within 3 days of receipt. After that the goods will be deemed accepted.',
  '',
  '3. Subject to the exclusive jurisdiction of the courts at Kashipur.',
].join('\n')

/** Previous 5-clause default — upgraded to DEFAULT_INVOICE_TERMS on firm load. */
export const LEGACY_INVOICE_TERMS_V1 = [
  '1. Payment is due within {{payment_days}} days from the date of invoice.',
  '   Late payment will attract interest @ 1.5% per month from the due date.',
  '',
  '2. Goods remain our property until full payment is received.',
  '   Risk of loss passes to the buyer on delivery/dispatch.',
  '',
  '3. Any discrepancy, shortage or quality issue must be reported in writing within 7 days of receipt.',
  '   After that the goods will be deemed accepted.',
  '',
  '4. Goods once sold are non-returnable except in case of manufacturing defect.',
  '   Custom size / printed boxes or jars are strictly non-returnable.',
  '',
  '5. Subject to the exclusive jurisdiction of the courts at Kashipur.',
].join('\n')

/** Previous 3-clause default with clause 2 split across two lines. */
export const LEGACY_INVOICE_TERMS_V2 = [
  '1. Payment is due within {{payment_days}} days from the date of invoice.',
  '   Late payment will attract interest @ 1.5% per month from the due date.',
  '',
  '2. Any discrepancy, shortage or quality issue must be reported in writing within 3 days of receipt.',
  '   After that the goods will be deemed accepted.',
  '',
  '3. Subject to the exclusive jurisdiction of the courts at Kashipur.',
].join('\n')

/** Used on the bill when the party has no payment days saved. */
export const DEFAULT_PAYMENT_DAYS = 7
export function shouldUpgradeInvoiceTerms(terms: string | null | undefined): boolean {
  const t = String(terms || '').trim()
  if (!t) return true
  if (t === LEGACY_INVOICE_TERMS_V1.trim()) return true
  if (t === LEGACY_INVOICE_TERMS_V2.trim()) return true
  // Heuristic: old 5-clause default still on the firm
  if (/Goods remain our property/i.test(t) && /Custom size \/ printed boxes/i.test(t)) return true
  if (/within 7 days of receipt/i.test(t) && /^5\./m.test(t)) return true
  // Split clause-2 “After that…” on its own indented line
  if (
    /within 3 days of receipt\.\s*$/m.test(t) &&
    /^\s+After that the goods will be deemed accepted\./m.test(t)
  ) {
    return true
  }
  return false
}

/** Normalize payment days from party / snapshot (blank → null). */
export function normalizePaymentDays(value: unknown): number | null {
  if (value === '' || value == null) return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

/**
 * Fill payment-days placeholders in firm terms (or default T&C).
 * Missing days become 7 so the clause never prints a blank.
 */
export function resolveInvoiceTerms(opts: {
  firmTerms?: string | null
  paymentDays?: number | null
}): string {
  const raw = String(opts.firmTerms || '').trim()
  const template = shouldUpgradeInvoiceTerms(raw) ? DEFAULT_INVOICE_TERMS : raw || DEFAULT_INVOICE_TERMS
  const daysNum = normalizePaymentDays(opts.paymentDays)
  const days = String(daysNum == null ? DEFAULT_PAYMENT_DAYS : daysNum)

  return template
    .replace(/\{\{\s*payment_days\s*\}\}/gi, days)
    .replace(/\{\{\s*days\s*\}\}/gi, days)
    .replace(/within\s+[_\u2013\u2014\-.]{3,}\s*days/gi, `within ${days} days`)
}
