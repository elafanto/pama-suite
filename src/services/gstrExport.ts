import * as XLSX from 'xlsx'
import { db } from '@/data/db'
import { getStateCode, getStateName, isGstinChecksumValid, isGstinValid, isInterstateGst, normalizeStateCode } from '@/services/gst'
import { gstrB2B, gstrB2C } from '@/services/reports'
import { isInvoiceDocsCancelled, isInvoiceGstrReportable } from '@/services/invoiceStatus'
import { isCreditOrDebitNote, isDeliveryChallan, isGstrMonthDoc, isTaxInvoiceDoc } from '@/services/invoiceDoc'
import { buildGstr1PortalJson, downloadJsonFile, periodToGstrFp, posCodeFromPlace, toPortalDate } from '@/services/gstrJson'
import type { Invoice, InvoiceItemLine } from '@/types/models'

/** Official GSTR-1 Excel Workbook Template V2.2 sheet names / columns. */
export const GSTR1_TEMPLATE_PATH = '/templates/GSTR1_Excel_Workbook_Template_V2.2.xlsx'

const B2B_SHEET = 'b2b,sez,de'
const B2CL_SHEET = 'b2cl'
const B2CS_SHEET = 'b2cs'
const HSN_B2B_SHEET = 'hsn(b2b)'
const HSN_B2C_SHEET = 'hsn(b2c)'
const DOCS_SHEET = 'docs'
const CDNR_SHEET = 'cdnr'
const CDNUR_SHEET = 'cdnur'

/** Inter-state unregistered invoice above this value → b2cl. ₹1,00,000 since Aug 2024. */
export const B2CL_INVOICE_THRESHOLD = 100000

const B2B_HEADERS = [
  'GSTIN/UIN of Recipient',
  'Receiver Name',
  'Invoice Number',
  'Invoice date',
  'Invoice Value',
  'Place Of Supply',
  'Reverse Charge',
  'Applicable % of Tax Rate',
  'Invoice Type',
  'E-Commerce GSTIN',
  'Rate',
  'Taxable Value',
  'Cess Amount',
] as const

const B2CL_HEADERS = [
  'Invoice Number',
  'Invoice date',
  'Invoice Value',
  'Place Of Supply',
  'Applicable % of Tax Rate',
  'Rate',
  'Taxable Value',
  'Cess Amount',
  'E-Commerce GSTIN',
] as const

const B2CS_HEADERS = [
  'Type',
  'Place Of Supply',
  'Applicable % of Tax Rate',
  'Rate',
  'Taxable Value',
  'Cess Amount',
  'E-Commerce GSTIN',
] as const

/** V2.2 order: Rate comes before Taxable Value. */
const HSN_HEADERS = [
  'HSN',
  'Description',
  'UQC',
  'Total Quantity',
  'Total Value',
  'Rate',
  'Taxable Value',
  'Integrated Tax Amount',
  'Central Tax Amount',
  'State/UT Tax Amount',
  'Cess Amount',
] as const

const DOCS_HEADERS = [
  'Nature of Document',
  'Sr. No. From',
  'Sr. No. To',
  'Total Number',
  'Cancelled',
] as const

const CDNR_HEADERS = [
  'GSTIN/UIN of Recipient',
  'Receiver Name',
  'Note Number',
  'Note Date',
  'Note Type',
  'Place Of Supply',
  'Reverse Charge',
  'Note Supply Type',
  'Note Value',
  'Applicable % of Tax Rate',
  'Rate',
  'Taxable Value',
  'Cess Amount',
] as const

const CDNUR_HEADERS = [
  'UR Type',
  'Note Number',
  'Note Date',
  'Note Type',
  'Place Of Supply',
  'Note Value',
  'Applicable % of Tax Rate',
  'Rate',
  'Taxable Value',
  'Cess Amount',
] as const

const UQC_MAP: Record<string, string> = {
  PCS: 'NOS-NUMBERS',
  NOS: 'NOS-NUMBERS',
  KG: 'KGS-KILOGRAMS',
  KGS: 'KGS-KILOGRAMS',
  MTR: 'MTR-METERS',
  BOX: 'BOX-BOX',
  SET: 'SET-SETS',
  BAG: 'BAG-BAGS',
  BDL: 'BDL-BUNDLES',
}

export interface GstrB2BExportRow {
  recipientGstin: string
  receiverName: string
  invoiceNumber: string
  invoiceDate: string
  invoiceValue: number
  placeOfSupply: string
  reverseCharge: 'Y' | 'N'
  applicableTaxRatePct: string
  invoiceType: string
  ecommerceGstin: string
  rate: number
  taxableValue: number
  cessAmount: number | ''
}

export interface GstrB2clExportRow {
  invoiceNumber: string
  invoiceDate: string
  invoiceValue: number
  placeOfSupply: string
  applicableTaxRatePct: string
  rate: number
  taxableValue: number
  cessAmount: number | ''
  ecommerceGstin: string
}

export interface GstrB2csExportRow {
  type: 'OE' | 'E'
  placeOfSupply: string
  applicableTaxRatePct: string
  rate: number
  taxableValue: number
  cessAmount: number | ''
  ecommerceGstin: string
}

export interface GstrHsnExportRow {
  hsn: string
  description: string
  uqc: string
  totalQuantity: number
  totalValue: number
  rate: number
  taxableValue: number
  igst: number
  cgst: number
  sgst: number
  cess: number | ''
}

export interface GstrDocsExportRow {
  nature: string
  srFrom: string
  srTo: string
  totalNumber: number
  cancelled: number
}

export interface GstrCdnrExportRow {
  recipientGstin: string
  receiverName: string
  noteNumber: string
  noteDate: string
  noteType: 'C' | 'D'
  placeOfSupply: string
  reverseCharge: 'Y' | 'N'
  noteSupplyType: string
  noteValue: number
  applicableTaxRatePct: string
  rate: number
  taxableValue: number
  cessAmount: number | ''
}

export interface GstrCdnurExportRow {
  urType: string
  noteNumber: string
  noteDate: string
  noteType: 'C' | 'D'
  placeOfSupply: string
  noteValue: number
  applicableTaxRatePct: string
  rate: number
  taxableValue: number
  cessAmount: number | ''
}

export interface Gstr1ExportPayload {
  b2b: GstrB2BExportRow[]
  b2cl: GstrB2clExportRow[]
  b2cs: GstrB2csExportRow[]
  hsnB2b: GstrHsnExportRow[]
  hsnB2c: GstrHsnExportRow[]
  docs: GstrDocsExportRow[]
  cdnr: GstrCdnrExportRow[]
  cdnur: GstrCdnurExportRow[]
}

function r2(n: number): number {
  return Math.round(n * 100) / 100
}

function docKind(inv: Invoice): string {
  return String(inv.doc_type || 'INVOICE').toUpperCase()
}

function isTaxInvoice(inv: Invoice): boolean {
  return isTaxInvoiceDoc(inv)
}

/** GST offline CSV date: 27-May-2026 */
export function formatGstrInvoiceDate(isoDate: string): string {
  if (!isoDate) return ''
  const d = new Date(isoDate.slice(0, 10) + 'T12:00:00')
  if (Number.isNaN(d.getTime())) return isoDate
  const day = d.getDate()
  const mon = d.toLocaleDateString('en-GB', { month: 'short' })
  const year = d.getFullYear()
  return `${day}-${mon}-${year}`
}

/** GST place of supply: 05-Uttarakhand */
export function formatPlaceOfSupply(inv: Invoice): string {
  const gst = inv.party_snapshot?.gst || inv.ship?.gstin || ''
  const rawState = inv.ship?.state || inv.party_snapshot?.state || ''
  const code = getStateCode(gst) || normalizeStateCode(rawState)
  const name = getStateName(code)
  if (!code) return ''
  return name === 'Unknown' ? code : `${code}-${name}`
}

export function toGstrUqc(unit: string | undefined): string {
  const raw = (unit || 'PCS').trim().toUpperCase()
  if (UQC_MAP[raw]) return UQC_MAP[raw]
  if (raw.includes('-')) return raw
  return `OTH-OTHERS`
}

/** Keep 4, 6, or 8 digit HSN. Other lengths stay so JSON can reject them with the bill number. */
export function exportHsnCode(hsn: string | undefined | null): string {
  return String(hsn ?? '').replace(/\D/g, '')
}

type HsnLineTaxable = {
  line: InvoiceItemLine
  hsn: string
  rate: number
  uqc: string
  qty: number
  taxable: number
}

/**
 * Post-discount line taxables (same basis as invoice taxBuckets).
 * Values are always positive document amounts — HSN aggregation applies credit-note sign.
 */
export function invoiceHsnLineTaxables(inv: Invoice): HsnLineTaxable[] {
  const items = inv.items || []
  if (!items.length) return []

  const discount = Math.max(0, r2(Number(inv.discount_amount) || 0))
  const grossRows = items.map((line) => ({
    line,
    gross: r2((Number(line.qty) || 0) * (Number(line.rate) || 0)),
  }))
  const grossSub = r2(grossRows.reduce((s, row) => s + row.gross, 0))

  return grossRows.map(({ line, gross }) => {
    const share = grossSub > 0 ? gross / grossSub : 0
    const taxable = r2(Math.max(0, gross - discount * share))
    return {
      line,
      hsn: exportHsnCode(line.hsn),
      rate: Number(line.gst) || 0,
      uqc: toGstrUqc(line.unit),
      qty: r2(Number(line.qty) || 0),
      taxable,
    }
  })
}

/**
 * Rate buckets for B2B/B2C/CDN sheets.
 * Prefer post-discount line taxables so sheets match hsn(b2b)/hsn(b2c).
 * Fall back to stored taxBuckets when items are missing (imports).
 */
function invoiceRateBuckets(inv: Invoice): { rate: number; taxable: number }[] {
  const lines = invoiceHsnLineTaxables(inv)
  if (lines.length) {
    const map = new Map<number, number>()
    for (const row of lines) {
      map.set(row.rate, r2((map.get(row.rate) || 0) + row.taxable))
    }
    return [...map.entries()]
      .map(([rate, taxable]) => ({ rate, taxable: r2(taxable) }))
      .filter((b) => b.taxable > 0 || b.rate >= 0)
      .sort((a, b) => a.rate - b.rate)
  }

  if (inv.taxBuckets && Object.keys(inv.taxBuckets).length) {
    return Object.entries(inv.taxBuckets)
      .map(([rate, bucket]) => ({
        rate: Number(rate),
        taxable: r2(bucket.taxable ?? 0),
      }))
      .filter((b) => b.taxable > 0 || b.rate >= 0)
      .sort((a, b) => a.rate - b.rate)
  }

  return []
}

function buyerGstin(inv: Invoice): string {
  return (inv.party_snapshot?.gst || inv.ship?.gstin || '').trim().toUpperCase()
}

function isRegisteredBuyer(inv: Invoice): boolean {
  const snap = inv.party_snapshot || {}
  const gst = buyerGstin(inv)
  return !snap.is_consumer && gst.length >= 10
}

/** Inter-state B2C invoice value above ₹1,00,000 → b2cl; else b2cs. */
export function isB2clInvoice(inv: Invoice): boolean {
  if (isRegisteredBuyer(inv)) return false
  if (!isInterstateGst(inv.gst_type)) return false
  return r2(inv.grand_total || 0) > B2CL_INVOICE_THRESHOLD
}

/** CDNUR is only B2CL / export notes. Small or intra-state B2C notes stay in B2CS. */
function isUnregisteredB2clNote(inv: Invoice): boolean {
  if (isRegisteredBuyer(inv)) return false
  if (!isInterstateGst(inv.gst_type)) return false
  return r2(Math.abs(inv.grand_total || 0)) > B2CL_INVOICE_THRESHOLD
}

export function buildGstrB2BExportRows(invoices: Invoice[]): GstrB2BExportRow[] {
  const rows: GstrB2BExportRow[] = []
  const b2b = gstrB2B(invoices.filter(isTaxInvoice)).sort(
    (a, b) => a.date.localeCompare(b.date) || a.bill_no.localeCompare(b.bill_no),
  )

  for (const inv of b2b) {
    const buckets = invoiceRateBuckets(inv)
    if (!buckets.length) {
      buckets.push({ rate: 0, taxable: r2(inv.sub || 0) })
    }
    const invoiceValue = r2(inv.grand_total || 0)
    for (const bucket of buckets) {
      rows.push({
        recipientGstin: buyerGstin(inv),
        receiverName: inv.party_name || '',
        invoiceNumber: inv.bill_no || '',
        invoiceDate: formatGstrInvoiceDate(inv.date),
        invoiceValue,
        placeOfSupply: formatPlaceOfSupply(inv),
        reverseCharge: 'N',
        applicableTaxRatePct: '',
        invoiceType: 'Regular B2B',
        ecommerceGstin: '',
        rate: bucket.rate,
        taxableValue: bucket.taxable,
        cessAmount: '',
      })
    }
  }
  return rows
}

export function buildGstrB2clExportRows(invoices: Invoice[]): GstrB2clExportRow[] {
  const rows: GstrB2clExportRow[] = []
  const list = gstrB2C(invoices.filter(isTaxInvoice))
    .filter(isB2clInvoice)
    .sort((a, b) => a.date.localeCompare(b.date) || a.bill_no.localeCompare(b.bill_no))

  for (const inv of list) {
    const buckets = invoiceRateBuckets(inv)
    if (!buckets.length) buckets.push({ rate: 0, taxable: r2(inv.sub || 0) })
    const invoiceValue = r2(inv.grand_total || 0)
    for (const bucket of buckets) {
      rows.push({
        invoiceNumber: inv.bill_no || '',
        invoiceDate: formatGstrInvoiceDate(inv.date),
        invoiceValue,
        placeOfSupply: formatPlaceOfSupply(inv),
        applicableTaxRatePct: '',
        rate: bucket.rate,
        taxableValue: bucket.taxable,
        cessAmount: '',
        ecommerceGstin: '',
      })
    }
  }
  return rows
}

export function buildGstrB2csExportRows(invoices: Invoice[]): GstrB2csExportRow[] {
  const map = new Map<string, GstrB2csExportRow>()
  const sales = gstrB2C(invoices.filter(isTaxInvoice)).filter((inv) => !isB2clInvoice(inv))
  const notes = invoices
    .filter(isCreditOrDebitNote)
    .filter((inv) => !isRegisteredBuyer(inv) && !isUnregisteredB2clNote(inv))

  const add = (inv: Invoice, sign: number) => {
    const pos = formatPlaceOfSupply(inv) || '97-Other Territory'
    const buckets = invoiceRateBuckets(inv)
    if (!buckets.length) buckets.push({ rate: 0, taxable: r2(inv.sub || 0) })
    for (const bucket of buckets) {
      const taxable = r2(bucket.taxable * sign)
      if (taxable === 0) continue
      const key = `OE|${pos}|${bucket.rate}`
      if (!map.has(key)) {
        map.set(key, {
          type: 'OE',
          placeOfSupply: pos,
          applicableTaxRatePct: '',
          rate: bucket.rate,
          taxableValue: 0,
          cessAmount: '',
          ecommerceGstin: '',
        })
      }
      const row = map.get(key)!
      row.taxableValue = r2(row.taxableValue + taxable)
    }
  }

  for (const inv of sales) add(inv, 1)
  for (const inv of notes) add(inv, docKind(inv) === 'CREDIT_NOTE' ? -1 : 1)

  return [...map.values()]
    .filter((row) => row.taxableValue !== 0)
    .sort((a, b) => a.placeOfSupply.localeCompare(b.placeOfSupply) || a.rate - b.rate)
}

function buildHsnRows(invoices: Invoice[]): GstrHsnExportRow[] {
  type Agg = GstrHsnExportRow
  const map = new Map<string, Agg>()

  for (const inv of invoices) {
    const isInter = isInterstateGst(inv.gst_type)
    // Credit notes reduce Table 12; debit notes / invoices add.
    const sign = docKind(inv) === 'CREDIT_NOTE' ? -1 : 1
    let lines = invoiceHsnLineTaxables(inv)

    // Imports / notes with taxBuckets but no item lines — keep taxable in Table 12
    // (portal will still flag blank HSN so it can be corrected).
    if (!lines.length && inv.taxBuckets && Object.keys(inv.taxBuckets).length) {
      lines = Object.entries(inv.taxBuckets).map(([rateKey, bucket]) => ({
        line: {
          item_id: null,
          name: inv.party_name || 'Supply',
          hsn: '',
          qty: 0,
          unit: 'NOS',
          rate: 0,
          gst: Number(rateKey) || 0,
        },
        hsn: '',
        rate: Number(rateKey) || 0,
        uqc: toGstrUqc('NOS'),
        qty: 0,
        taxable: r2(bucket.taxable ?? 0),
      }))
    }

    for (const rowLine of lines) {
      if (Math.abs(rowLine.taxable) < 0.005 && Math.abs(rowLine.qty) < 0.005) continue

      const hsn = rowLine.hsn
      const rate = rowLine.rate
      const uqc = rowLine.uqc
      const key = `${hsn || '_MISSING_'}|${rate}|${uqc}`
      const taxable = r2(rowLine.taxable * sign)
      const qty = r2(rowLine.qty * sign)
      const tax = r2((Math.abs(taxable) * rate) / 100) * (taxable < 0 ? -1 : 1)
      const igst = isInter ? tax : 0
      const cgst = isInter ? 0 : r2(Math.abs(tax) / 2) * (tax < 0 ? -1 : 1)
      const sgst = isInter ? 0 : r2(tax - cgst)

      if (!map.has(key)) {
        map.set(key, {
          hsn: hsn || '',
          description: rowLine.line.name || '',
          uqc,
          totalQuantity: 0,
          totalValue: 0,
          rate,
          taxableValue: 0,
          igst: 0,
          cgst: 0,
          sgst: 0,
          cess: '',
        })
      }
      const row = map.get(key)!
      row.totalQuantity = r2(row.totalQuantity + qty)
      row.taxableValue = r2(row.taxableValue + taxable)
      row.igst = r2(row.igst + igst)
      row.cgst = r2(row.cgst + cgst)
      row.sgst = r2(row.sgst + sgst)
      if (!row.description && rowLine.line.name) row.description = rowLine.line.name
    }
  }

  // Portal rejects intra rows unless CGST and SGST are exactly equal.
  for (const row of map.values()) {
    if (row.igst !== 0) {
      row.cgst = 0
      row.sgst = 0
    } else {
      const half = r2(Math.abs(r2(row.cgst + row.sgst)) / 2) * (row.cgst + row.sgst < 0 ? -1 : 1)
      row.cgst = half
      row.sgst = half
    }
    row.totalValue = r2(row.taxableValue + row.igst + row.cgst + row.sgst)
  }

  return [...map.values()]
    .filter((row) => row.taxableValue !== 0 || row.totalQuantity !== 0)
    .sort((a, b) => Math.abs(b.taxableValue) - Math.abs(a.taxableValue))
}

/** B2B invoices + registered-buyer credit/debit notes → hsn(b2b). */
export function buildGstrHsnB2BExportRows(invoices: Invoice[]): GstrHsnExportRow[] {
  const taxInv = gstrB2B(invoices.filter(isTaxInvoice))
  const notes = invoices.filter(isCreditOrDebitNote).filter(isRegisteredBuyer)
  return buildHsnRows([...taxInv, ...notes])
}

/**
 * B2C invoices + unregistered-buyer credit/debit notes → hsn(b2c).
 * Portal Table 12 cross-checks b2cl+b2cs+cdnur (+exemp) against this sheet.
 */
export function buildGstrHsnB2CExportRows(invoices: Invoice[]): GstrHsnExportRow[] {
  const taxInv = gstrB2C(invoices.filter(isTaxInvoice))
  const notes = invoices.filter(isCreditOrDebitNote).filter((inv) => !isRegisteredBuyer(inv))
  return buildHsnRows([...taxInv, ...notes])
}

function sortBillNos(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

function billSeriesPrefix(billNo: string): string {
  const s = String(billNo || '').trim()
  const m = s.match(/^(.*?)(\d+)$/)
  return (m ? m[1] : s).toUpperCase()
}

/** Table 13 — one from–to per number prefix. A new prefix starts a new row. */
function docsRowsForNature(nature: string, docs: Invoice[]): GstrDocsExportRow[] {
  const withNos = docs.filter((i) => String(i.bill_no || '').trim())
  if (!withNos.length) return []
  const sorted = [...withNos].sort((a, b) => sortBillNos(String(a.bill_no), String(b.bill_no)))
  const runs: Invoice[][] = []
  for (const doc of sorted) {
    const prefix = billSeriesPrefix(doc.bill_no)
    const last = runs[runs.length - 1]
    if (!last || billSeriesPrefix(last[0].bill_no) !== prefix) runs.push([doc])
    else last.push(doc)
  }
  return runs.map((run) => {
    const nos = run.map((i) => String(i.bill_no).trim())
    return {
      nature,
      srFrom: nos[0],
      srTo: nos[nos.length - 1],
      totalNumber: run.length,
      cancelled: run.filter((i) => isInvoiceDocsCancelled(i)).length,
    }
  })
}

/**
 * GSTR-1 Table 13 — Documents Issued.
 * Pass period docs including soft-deleted / cancelled; cancelled = cancelled_at || is_deleted.
 */
export function buildGstrDocsExportRows(invoices: Invoice[]): GstrDocsExportRow[] {
  const rows: GstrDocsExportRow[] = []
  rows.push(...docsRowsForNature(
    'Invoices for outward supply',
    invoices.filter(isTaxInvoice),
  ))
  rows.push(...docsRowsForNature(
    'Credit Note',
    invoices.filter((i) => docKind(i) === 'CREDIT_NOTE'),
  ))
  rows.push(...docsRowsForNature(
    'Debit Note',
    invoices.filter((i) => docKind(i) === 'DEBIT_NOTE'),
  ))
  rows.push(...docsRowsForNature(
    'Delivery Challan for job work',
    invoices.filter((i) => isDeliveryChallan(i)),
  ))
  return rows
}

function buildNoteRateRows(inv: Invoice): { rate: number; taxable: number }[] {
  const buckets = invoiceRateBuckets(inv)
  if (!buckets.length) return [{ rate: 0, taxable: r2(inv.sub || 0) }]
  return buckets
}

export function buildGstrCdnrExportRows(invoices: Invoice[]): GstrCdnrExportRow[] {
  const rows: GstrCdnrExportRow[] = []
  const notes = invoices
    .filter(isCreditOrDebitNote)
    .filter(isRegisteredBuyer)
    .sort((a, b) => a.date.localeCompare(b.date) || a.bill_no.localeCompare(b.bill_no))

  for (const inv of notes) {
    const noteType: 'C' | 'D' = docKind(inv) === 'DEBIT_NOTE' ? 'D' : 'C'
    const noteValue = r2(inv.grand_total || 0)
    for (const bucket of buildNoteRateRows(inv)) {
      rows.push({
        recipientGstin: buyerGstin(inv),
        receiverName: inv.party_name || '',
        noteNumber: inv.bill_no || '',
        noteDate: formatGstrInvoiceDate(inv.date),
        noteType,
        placeOfSupply: formatPlaceOfSupply(inv),
        reverseCharge: 'N',
        noteSupplyType: 'Regular B2B',
        noteValue,
        applicableTaxRatePct: '',
        rate: bucket.rate,
        taxableValue: bucket.taxable,
        cessAmount: '',
      })
    }
  }
  return rows
}

export function buildGstrCdnurExportRows(invoices: Invoice[]): GstrCdnurExportRow[] {
  const rows: GstrCdnurExportRow[] = []
  const notes = invoices
    .filter(isCreditOrDebitNote)
    .filter(isUnregisteredB2clNote)
    .sort((a, b) => a.date.localeCompare(b.date) || a.bill_no.localeCompare(b.bill_no))

  for (const inv of notes) {
    const noteType: 'C' | 'D' = docKind(inv) === 'DEBIT_NOTE' ? 'D' : 'C'
    const noteValue = r2(inv.grand_total || 0)
    for (const bucket of buildNoteRateRows(inv)) {
      rows.push({
        urType: 'B2CL',
        noteNumber: inv.bill_no || '',
        noteDate: formatGstrInvoiceDate(inv.date),
        noteType,
        placeOfSupply: formatPlaceOfSupply(inv),
        noteValue,
        applicableTaxRatePct: '',
        rate: bucket.rate,
        taxableValue: bucket.taxable,
        cessAmount: '',
      })
    }
  }
  return rows
}

/**
 * Build full GSTR-1 export payload.
 * Cancelled / hard-deleted bills are excluded from B2B/B2C/HSN/CDN and counted only in `docs` (Table 13).
 */
export function buildGstr1ExportPayload(invoices: Invoice[]): Gstr1ExportPayload {
  const active = invoices.filter((i) => isInvoiceGstrReportable(i))
  return {
    b2b: buildGstrB2BExportRows(active),
    b2cl: buildGstrB2clExportRows(active),
    b2cs: buildGstrB2csExportRows(active),
    hsnB2b: buildGstrHsnB2BExportRows(active),
    hsnB2c: buildGstrHsnB2CExportRows(active),
    docs: buildGstrDocsExportRows(invoices),
    cdnr: buildGstrCdnrExportRows(active),
    cdnur: buildGstrCdnurExportRows(active),
  }
}

export interface GstrJsonBillIssue {
  billNo: string
  reason: string
}

export interface GstrJsonCheck {
  label: string
  ok: boolean
  detail: string
}

export interface GstrJsonReview {
  ok: boolean
  included: number
  blocked: GstrJsonBillIssue[]
  checks: GstrJsonCheck[]
}

function hsnDigitsOk(hsn: string): boolean {
  return /^\d{4}$|^\d{6}$|^\d{8}$/.test(hsn)
}

function badHsnReason(inv: Invoice): string | null {
  const lines = invoiceHsnLineTaxables(inv)
  const checked = lines.length
    ? lines.map((line) => ({ hsn: line.hsn, taxable: line.taxable, qty: line.qty }))
    : Object.values(inv.taxBuckets || {}).map((bucket) => ({
      hsn: '',
      taxable: r2(bucket.taxable ?? 0),
      qty: 0,
    }))
  for (const line of checked) {
    if (Math.abs(line.taxable) < 0.005 && Math.abs(line.qty) < 0.005) continue
    const hsn = exportHsnCode(line.hsn)
    if (!hsnDigitsOk(hsn)) return `HSN ${hsn || 'blank'} is invalid. Use 4, 6, or 8 digits.`
  }
  return null
}

function portalValueGap(inv: Invoice): number | null {
  const buckets = invoiceRateBuckets(inv)
  if (!buckets.length) return null
  const inter = isInterstateGst(inv.gst_type)
  let sum = 0
  for (const bucket of buckets) {
    const tax = r2((Math.abs(bucket.taxable) * bucket.rate) / 100) * (bucket.taxable < 0 ? -1 : 1)
    const half = r2(Math.abs(tax) / 2) * (tax < 0 ? -1 : 1)
    sum = r2(sum + bucket.taxable + (inter ? tax : r2(half + half)))
  }
  const gap = Math.abs(r2(inv.grand_total || 0) - sum)
  return gap > 1 ? gap : null
}

export interface GstrBillHistoryLabel {
  section: 'B2B' | 'B2CL' | 'B2CS' | 'Note' | 'Challan'
  /** CDNR / CDNUR / B2CS when the row is a credit or debit note. */
  noteKind: '' | 'CDNR' | 'CDNUR' | 'B2CS'
  inJson: boolean
  /** Why it will not go into JSON. Empty when inJson is true. */
  reason: string
  text: string
}

function historyFaceText(
  section: GstrBillHistoryLabel['section'],
  noteKind: GstrBillHistoryLabel['noteKind'],
): string {
  if (section === 'Challan') return 'Challan'
  if (section === 'Note') return noteKind === 'CDNR' ? 'B2B' : 'B2C'
  if (section === 'B2B') return 'B2B'
  return 'B2C'
}

/** Per-bill GSTR-1 section for Sales History. Does not rebuild the month JSON. */
export function gstrBillHistoryLabel(inv: Invoice): GstrBillHistoryLabel {
  if (isDeliveryChallan(inv)) {
    const reason = 'Delivery challans are not included in JSON'
    return { section: 'Challan', noteKind: '', inJson: false, reason, text: historyFaceText('Challan', '') }
  }
  if (!isTaxInvoice(inv) && !isCreditOrDebitNote(inv)) {
    const reason = 'This document is not included in JSON'
    return { section: 'B2CS', noteKind: '', inJson: false, reason, text: historyFaceText('B2CS', '') }
  }

  let section: GstrBillHistoryLabel['section'] = 'B2CS'
  let noteKind: GstrBillHistoryLabel['noteKind'] = ''
  if (isCreditOrDebitNote(inv)) {
    section = 'Note'
    if (isRegisteredBuyer(inv)) noteKind = 'CDNR'
    else if (isUnregisteredB2clNote(inv)) noteKind = 'CDNUR'
    else noteKind = 'B2CS'
  } else if (isRegisteredBuyer(inv)) {
    section = 'B2B'
  } else if (isB2clInvoice(inv)) {
    section = 'B2CL'
  }

  if (!isInvoiceGstrReportable(inv)) {
    const reason = inv.is_deleted ? 'Deleted — not included in JSON' : 'Cancelled — not included in JSON'
    return { section, noteKind, inJson: false, reason, text: historyFaceText(section, noteKind) }
  }

  const reasons: string[] = []
  if (isRegisteredBuyer(inv)) {
    const gstin = buyerGstin(inv)
    if (!isGstinValid(gstin)) reasons.push(`GSTIN ${gstin || 'blank'} pattern is invalid`)
    else if (!isGstinChecksumValid(gstin)) reasons.push(`GSTIN ${gstin} checksum is invalid`)
  }
  const date = toPortalDate(formatGstrInvoiceDate(inv.date))
  if (!/^\d{2}-\d{2}-\d{4}$/.test(date)) reasons.push(`date is invalid (${inv.date || 'blank'})`)
  if (!/^\d{2}$/.test(posCodeFromPlace(formatPlaceOfSupply(inv)))) reasons.push('place of supply is invalid')
  const hsnReason = badHsnReason(inv)
  if (hsnReason) reasons.push(hsnReason)
  const gap = portalValueGap(inv)
  if (gap != null) reasons.push(`bill value and tax differ by ₹${gap.toFixed(2)} (more than ₹1)`)

  const inJson = reasons.length === 0
  return {
    section,
    noteKind,
    inJson,
    reason: reasons.join('; '),
    text: historyFaceText(section, noteKind),
  }
}

/** Block JSON when a bill would be dropped or its value rewritten. */
export function reviewGstr1Json(invoices: Invoice[]): GstrJsonReview {
  const bills = invoices
    .filter((inv) => isInvoiceGstrReportable(inv))
    .filter((inv) => isTaxInvoice(inv) || isCreditOrDebitNote(inv))
  const blocked: GstrJsonBillIssue[] = []
  const blockedIds = new Set<string>()
  let intra = 0
  let b2clCount = 0

  for (const inv of bills) {
    const billNo = inv.bill_no || inv.id.slice(0, 8)
    const reasons: string[] = []
    if (isRegisteredBuyer(inv)) {
      const gstin = buyerGstin(inv)
      if (!isGstinValid(gstin)) reasons.push(`GSTIN ${gstin || 'blank'} pattern is invalid`)
      else if (!isGstinChecksumValid(gstin)) reasons.push(`GSTIN ${gstin} checksum is invalid`)
    }
    const date = toPortalDate(formatGstrInvoiceDate(inv.date))
    if (!/^\d{2}-\d{2}-\d{4}$/.test(date)) reasons.push(`date is invalid (${inv.date || 'blank'})`)
    if (!/^\d{2}$/.test(posCodeFromPlace(formatPlaceOfSupply(inv)))) reasons.push('place of supply is invalid')
    const hsnReason = badHsnReason(inv)
    if (hsnReason) reasons.push(hsnReason)
    const gap = portalValueGap(inv)
    if (gap != null) reasons.push(`bill value and tax differ by ₹${gap.toFixed(2)} (more than ₹1)`)
    if (!isInterstateGst(inv.gst_type)) intra += 1
    if (isB2clInvoice(inv)) {
      b2clCount += 1
      if (r2(inv.grand_total || 0) <= B2CL_INVOICE_THRESHOLD) {
        reasons.push('Marked B2CL but value is not above ₹1,00,000')
      }
    } else if (
      isTaxInvoice(inv)
      && !isRegisteredBuyer(inv)
      && isInterstateGst(inv.gst_type)
      && r2(inv.grand_total || 0) > B2CL_INVOICE_THRESHOLD
    ) {
      reasons.push('Inter-state B2C above ₹1,00,000 should be B2CL')
    }
    if (reasons.length) {
      blockedIds.add(inv.id)
      blocked.push({ billNo, reason: reasons.join('; ') })
    }
  }

  const payload = buildGstr1ExportPayload(invoices)
  const hsnB2b = r2(payload.hsnB2b.reduce((s, row) => s + row.taxableValue, 0))
  const hsnB2c = r2(payload.hsnB2c.reduce((s, row) => s + row.taxableValue, 0))
  const sheetB2b = r2(
    payload.b2b.reduce((s, row) => s + row.taxableValue, 0)
    + payload.cdnr.reduce((s, row) => s + row.taxableValue * (row.noteType === 'C' ? -1 : 1), 0),
  )
  const sheetB2c = r2(
    payload.b2cl.reduce((s, row) => s + row.taxableValue, 0)
    + payload.b2cs.reduce((s, row) => s + row.taxableValue, 0)
    + payload.cdnur.reduce((s, row) => s + row.taxableValue * (row.noteType === 'C' ? -1 : 1), 0),
  )
  const hsnOk = Math.abs(hsnB2b - sheetB2b) <= 1 && Math.abs(hsnB2c - sheetB2c) <= 1
  const checks: GstrJsonCheck[] = [
    {
      label: 'GSTIN checksum',
      ok: !blocked.some((row) => /GSTIN/.test(row.reason)),
      detail: blocked.some((row) => /GSTIN/.test(row.reason)) ? 'GSTIN on the bills below is invalid' : 'Pattern and checksum are valid',
    },
    {
      label: 'CGST = SGST',
      ok: true,
      detail: `${intra} intra-state bills have equal CGST and SGST`,
    },
    {
      label: 'Bill value vs tax',
      ok: !blocked.some((row) => row.reason.includes('differ')),
      detail: blocked.some((row) => row.reason.includes('differ')) ? 'Some bills differ from tax by more than ₹1' : 'Difference is within ₹1',
    },
    {
      label: 'HSN vs invoices',
      ok: hsnOk,
      detail: hsnOk
        ? `B2B ₹${hsnB2b} · B2C ₹${hsnB2c}`
        : `HSN B2B ₹${hsnB2b} / bills ₹${sheetB2b}; HSN B2C ₹${hsnB2c} / bills ₹${sheetB2c}`,
    },
    {
      label: 'B2CL ₹1 lakh',
      ok: !blocked.some((row) => row.reason.includes('1,00,000') || row.reason.includes('B2CL')),
      detail: `${b2clCount} B2CL bills (above ₹1,00,000)`,
    },
  ]
  return {
    ok: blocked.length === 0 && checks.every((check) => check.ok),
    included: bills.length - blockedIds.size,
    blocked,
    checks,
  }
}

export function formatGstrReviewError(review: GstrJsonReview): string {
  const lines = [
    ...review.blocked.map((row) => `${row.billNo}: ${row.reason}`),
    ...review.checks.filter((check) => !check.ok).map((check) => `${check.label}: ${check.detail}`),
  ]
  return `JSON was not created.\n${lines.join('\n')}`
}

function b2bRowToArray(row: GstrB2BExportRow): (string | number)[] {
  return [
    row.recipientGstin,
    row.receiverName,
    row.invoiceNumber,
    row.invoiceDate,
    row.invoiceValue,
    row.placeOfSupply,
    row.reverseCharge,
    row.applicableTaxRatePct,
    row.invoiceType,
    row.ecommerceGstin,
    row.rate,
    row.taxableValue,
    row.cessAmount,
  ]
}

function b2clRowToArray(row: GstrB2clExportRow): (string | number)[] {
  return [
    row.invoiceNumber,
    row.invoiceDate,
    row.invoiceValue,
    row.placeOfSupply,
    row.applicableTaxRatePct,
    row.rate,
    row.taxableValue,
    row.cessAmount,
    row.ecommerceGstin,
  ]
}

function b2csRowToArray(row: GstrB2csExportRow): (string | number)[] {
  return [
    row.type,
    row.placeOfSupply,
    row.applicableTaxRatePct,
    row.rate,
    row.taxableValue,
    row.cessAmount,
    row.ecommerceGstin,
  ]
}

function hsnRowToArray(row: GstrHsnExportRow): (string | number)[] {
  return [
    row.hsn,
    row.description,
    row.uqc,
    row.totalQuantity,
    row.totalValue,
    row.rate,
    row.taxableValue,
    row.igst,
    row.cgst,
    row.sgst,
    row.cess,
  ]
}

function docsRowToArray(row: GstrDocsExportRow): (string | number)[] {
  return [row.nature, row.srFrom, row.srTo, row.totalNumber, row.cancelled]
}

function cdnrRowToArray(row: GstrCdnrExportRow): (string | number)[] {
  return [
    row.recipientGstin,
    row.receiverName,
    row.noteNumber,
    row.noteDate,
    row.noteType,
    row.placeOfSupply,
    row.reverseCharge,
    row.noteSupplyType,
    row.noteValue,
    row.applicableTaxRatePct,
    row.rate,
    row.taxableValue,
    row.cessAmount,
  ]
}

function cdnurRowToArray(row: GstrCdnurExportRow): (string | number)[] {
  return [
    row.urType,
    row.noteNumber,
    row.noteDate,
    row.noteType,
    row.placeOfSupply,
    row.noteValue,
    row.applicableTaxRatePct,
    row.rate,
    row.taxableValue,
    row.cessAmount,
  ]
}

export function periodMonthBounds(period: string): { from: string; to: string } {
  const [y, m] = period.split('-').map(Number)
  if (!y || !m) {
    const d = new Date()
    const yy = d.getFullYear()
    const mm = d.getMonth() + 1
    const last = new Date(yy, mm, 0).getDate()
    const p = `${yy}-${String(mm).padStart(2, '0')}`
    return { from: `${p}-01`, to: `${p}-${String(last).padStart(2, '0')}` }
  }
  const last = new Date(y, m, 0).getDate()
  const p = `${y}-${String(m).padStart(2, '0')}`
  return { from: `${p}-01`, to: `${p}-${String(last).padStart(2, '0')}` }
}

/** Period tax invoices + notes, including soft-deleted (for Table 13). */
export function filterMonthDocsAll(invoices: Invoice[], from: string, to: string): Invoice[] {
  return invoices.filter(
    (i) =>
      i.date >= from
      && i.date <= to
      && isGstrMonthDoc(i),
  )
}

/** Active (non-deleted, non-cancelled) period docs — B2B/B2C/HSN/CDN. */
export function filterMonthDocsActive(invoices: Invoice[], from: string, to: string): Invoice[] {
  return filterMonthDocsAll(invoices, from, to).filter((i) => isInvoiceGstrReportable(i))
}

/** Load firm invoices for a GSTR month from Dexie (includes soft-deleted). */
export async function loadPeriodInvoicesForGstr(firmId: string, period: string): Promise<Invoice[]> {
  if (!firmId) return []
  const { from, to } = periodMonthBounds(period)
  const all = await db.invoices.where('firm_id').equals(firmId).toArray()
  return filterMonthDocsAll(all, from, to)
}

function sheetTitleRows(title: string, headers: readonly string[]): (string | number)[][] {
  return [
    [title],
    [],
    [],
    [...headers],
  ]
}

/** Fallback workbook when official template file is unavailable (tests / offline). */
export function buildGstr1WorkbookFromPayload(payload: Gstr1ExportPayload): XLSX.WorkBook {
  const wb = XLSX.utils.book_new()

  const sheets: Array<{ name: string; title: string; headers: readonly string[]; rows: (string | number)[][] }> = [
    {
      name: B2B_SHEET,
      title: 'Summary For B2B, SEZ, DE (4A, 4B, 6B, 6C)',
      headers: B2B_HEADERS,
      rows: payload.b2b.map(b2bRowToArray),
    },
    {
      name: B2CL_SHEET,
      title: 'Summary For B2CL(5)',
      headers: B2CL_HEADERS,
      rows: payload.b2cl.map(b2clRowToArray),
    },
    {
      name: B2CS_SHEET,
      title: 'Summary For B2CS(7)',
      headers: B2CS_HEADERS,
      rows: payload.b2cs.map(b2csRowToArray),
    },
    {
      name: HSN_B2B_SHEET,
      title: 'Summary For HSN(12)',
      headers: HSN_HEADERS,
      rows: payload.hsnB2b.map(hsnRowToArray),
    },
    {
      name: HSN_B2C_SHEET,
      title: 'Summary For HSN(12)',
      headers: HSN_HEADERS,
      rows: payload.hsnB2c.map(hsnRowToArray),
    },
    {
      name: DOCS_SHEET,
      title: 'Summary of documents issued during the tax period (13)',
      headers: DOCS_HEADERS,
      rows: payload.docs.map(docsRowToArray),
    },
    {
      name: CDNR_SHEET,
      title: 'Summary For CDNR(9B)',
      headers: CDNR_HEADERS,
      rows: payload.cdnr.map(cdnrRowToArray),
    },
    {
      name: CDNUR_SHEET,
      title: 'Summary For CDNUR(9B)',
      headers: CDNUR_HEADERS,
      rows: payload.cdnur.map(cdnurRowToArray),
    },
  ]

  for (const s of sheets) {
    const aoa = [...sheetTitleRows(s.title, s.headers), ...s.rows]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), s.name)
  }
  return wb
}

function fillSheetFromRow5(wb: XLSX.WorkBook, sheetName: string, rows: (string | number)[][]) {
  const ws = wb.Sheets[sheetName]
  if (!ws || !rows.length) return
  XLSX.utils.sheet_add_aoa(ws, rows, { origin: 'A5' })
}

export function fillGstr1TemplateWorkbook(
  templateWb: XLSX.WorkBook,
  payload: Gstr1ExportPayload,
): XLSX.WorkBook {
  fillSheetFromRow5(templateWb, B2B_SHEET, payload.b2b.map(b2bRowToArray))
  fillSheetFromRow5(templateWb, B2CL_SHEET, payload.b2cl.map(b2clRowToArray))
  fillSheetFromRow5(templateWb, B2CS_SHEET, payload.b2cs.map(b2csRowToArray))
  fillSheetFromRow5(templateWb, HSN_B2B_SHEET, payload.hsnB2b.map(hsnRowToArray))
  fillSheetFromRow5(templateWb, HSN_B2C_SHEET, payload.hsnB2c.map(hsnRowToArray))
  fillSheetFromRow5(templateWb, DOCS_SHEET, payload.docs.map(docsRowToArray))
  fillSheetFromRow5(templateWb, CDNR_SHEET, payload.cdnr.map(cdnrRowToArray))
  fillSheetFromRow5(templateWb, CDNUR_SHEET, payload.cdnur.map(cdnurRowToArray))
  return templateWb
}

export async function loadGstr1TemplateWorkbook(
  templateUrl = GSTR1_TEMPLATE_PATH,
): Promise<XLSX.WorkBook | null> {
  try {
    const res = await fetch(templateUrl)
    if (!res.ok) return null
    const buf = await res.arrayBuffer()
    return XLSX.read(buf, { type: 'array' })
  } catch {
    return null
  }
}

/** @deprecated kept for older call sites — prefer buildGstr1WorkbookFromPayload */
export function buildGstrB2BWorkbook(b2bRows: GstrB2BExportRow[]): XLSX.WorkBook {
  return buildGstr1WorkbookFromPayload({
    b2b: b2bRows,
    b2cl: [],
    b2cs: [],
    hsnB2b: [],
    hsnB2c: [],
    docs: [],
    cdnr: [],
    cdnur: [],
  })
}

/** @deprecated */
export function buildGstrHsnWorkbook(hsnRows: GstrHsnExportRow[]): XLSX.WorkBook {
  return buildGstr1WorkbookFromPayload({
    b2b: [],
    b2cl: [],
    b2cs: [],
    hsnB2b: hsnRows,
    hsnB2c: [],
    docs: [],
    cdnr: [],
    cdnur: [],
  })
}

export type GstrDownloadResult =
  | {
      ok: true
      file: string
      usedOfficialTemplate: boolean
      counts: {
        b2b: number
        b2cl: number
        b2cs: number
        hsnB2b: number
        hsnB2c: number
        docs: number
        docsTotal: number
        docsCancelled: number
        cdnr: number
        cdnur: number
      }
      docsSummary: GstrDocsExportRow[]
    }
  | { ok: false; error: string }

async function loadGstr1PayloadForPeriod(opts: {
  firmId?: string
  invoices?: Invoice[]
  period: string
  gstin: string
}): Promise<{ ok: true; gstin: string; payload: Gstr1ExportPayload } | { ok: false; error: string }> {
  const gstin = (opts.gstin || '').trim().toUpperCase()
  if (!gstin) return { ok: false, error: 'Firm GSTIN missing — add it in Settings → Firm profile.' }

  const { from, to } = periodMonthBounds(opts.period)
  const source = opts.firmId
    ? await loadPeriodInvoicesForGstr(opts.firmId, opts.period)
    : filterMonthDocsAll(opts.invoices || [], from, to)
  return { ok: true, gstin, payload: buildGstr1ExportPayload(source) }
}

function countsFromPayload(payload: Gstr1ExportPayload) {
  const docsTotal = payload.docs.reduce((s, r) => s + r.totalNumber, 0)
  const docsCancelled = payload.docs.reduce((s, r) => s + r.cancelled, 0)
  return {
    b2b: payload.b2b.length,
    b2cl: payload.b2cl.length,
    b2cs: payload.b2cs.length,
    hsnB2b: payload.hsnB2b.length,
    hsnB2c: payload.hsnB2c.length,
    docs: payload.docs.length,
    docsTotal,
    docsCancelled,
    cdnr: payload.cdnr.length,
    cdnur: payload.cdnur.length,
  }
}

export async function downloadGstrOfflineExcel(opts: {
  /** When set, loads period invoices from Dexie including soft-deleted (preferred). */
  firmId?: string
  /** Fallback / tests when firmId not provided. May include soft-deleted for Table 13. */
  invoices?: Invoice[]
  period: string
  gstin: string
  firmName?: string
  /** Prefer generated V2.2 sheets; official 7MB template freezes many browsers. */
  useOfficialTemplate?: boolean
  templateUrl?: string
}): Promise<GstrDownloadResult> {
  const loaded = await loadGstr1PayloadForPeriod(opts)
  if (!loaded.ok) return loaded
  const { gstin, payload } = loaded

  // Default: lightweight workbook with official sheet names + V2.2 column headers.
  // Optional: fill GST portal template (large; can hang mobile / low-RAM browsers).
  let usedOfficialTemplate = false
  let wb = buildGstr1WorkbookFromPayload(payload)
  if (opts.useOfficialTemplate) {
    const template = await loadGstr1TemplateWorkbook(opts.templateUrl || GSTR1_TEMPLATE_PATH)
    if (template) {
      wb = fillGstr1TemplateWorkbook(template, payload)
      usedOfficialTemplate = true
    }
  }

  const fp = opts.period.replace('-', '')
  const safeGstin = gstin.replace(/[^A-Z0-9]/gi, '')
  const file = `GSTR1_${safeGstin}_${fp}_V2.2.xlsx`
  XLSX.writeFile(wb, file)

  return {
    ok: true,
    file,
    usedOfficialTemplate,
    counts: countsFromPayload(payload),
    docsSummary: payload.docs,
  }
}

export type GstrJsonDownloadResult =
  | {
      ok: true
      file: string
      counts: ReturnType<typeof countsFromPayload>
      docsSummary: GstrDocsExportRow[]
    }
  | { ok: false; error: string }

/** Download GST portal offline JSON for the same month as Excel (ready to upload). */
export async function previewGstr1Json(opts: {
  firmId?: string
  invoices?: Invoice[]
  period: string
  gstin: string
}): Promise<GstrJsonReview | { ok: false; error: string }> {
  const gstin = (opts.gstin || '').trim().toUpperCase()
  if (!gstin) return { ok: false, error: 'Firm GSTIN missing — add it in Settings → Firm profile.' }
  const { from, to } = periodMonthBounds(opts.period)
  const source = opts.firmId
    ? await loadPeriodInvoicesForGstr(opts.firmId, opts.period)
    : filterMonthDocsAll(opts.invoices || [], from, to)
  return reviewGstr1Json(source)
}

export async function downloadGstrOfflineJson(opts: {
  firmId?: string
  invoices?: Invoice[]
  period: string
  gstin: string
}): Promise<GstrJsonDownloadResult> {
  const preview = await previewGstr1Json(opts)
  if ('error' in preview) return preview
  if (!preview.ok) return { ok: false, error: formatGstrReviewError(preview) }

  const loaded = await loadGstr1PayloadForPeriod(opts)
  if (!loaded.ok) return loaded
  const { gstin, payload } = loaded

  let json
  try {
    json = buildGstr1PortalJson(payload, { gstin, period: opts.period })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'JSON was not created'
    return { ok: false, error: message }
  }
  const fp = periodToGstrFp(opts.period) || opts.period.replace('-', '')
  const safeGstin = gstin.replace(/[^A-Z0-9]/gi, '')
  const file = `GSTR1_${safeGstin}_${fp}.json`
  downloadJsonFile(file, json)

  return {
    ok: true,
    file,
    counts: countsFromPayload(payload),
    docsSummary: payload.docs,
  }
}
