/**
 * GST portal / offline-tool GSTR-1 JSON (same shape as return-period upload JSON).
 * Built from our V2.2 Excel export payload so Excel and JSON stay in sync.
 */
import * as XLSX from 'xlsx'
import { isGstinChecksumValid, normalizeStateCode } from '@/services/gst'
import type {
  Gstr1ExportPayload,
  GstrB2BExportRow,
  GstrB2clExportRow,
  GstrB2csExportRow,
  GstrCdnrExportRow,
  GstrCdnurExportRow,
  GstrDocsExportRow,
  GstrHsnExportRow,
} from '@/services/gstrExport'

function r2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100
}

/** YYYY-MM → MMYYYY (portal filing period). */
export function periodToGstrFp(period: string): string {
  const [y, m] = String(period || '').split('-')
  if (!y || !m) return ''
  return `${m.padStart(2, '0')}${y}`
}

/** "05-Uttarakhand", "Uttarakhand", or "05" → "05". */
export function posCodeFromPlace(place: string | undefined | null): string {
  return normalizeStateCode(place)
}

const MONTH_NUM: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
}

/**
 * Portal JSON dates are DD-MM-YYYY.
 * Excel V2.2 stores 4-Oct-2026 / 27-May-2026 — that string fails schema upload.
 */
export function toPortalDate(raw: string | number | Date | null | undefined): string {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const dd = String(raw.getDate()).padStart(2, '0')
    const mm = String(raw.getMonth() + 1).padStart(2, '0')
    return `${dd}-${mm}-${raw.getFullYear()}`
  }
  if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
    const dc = XLSX.SSF.parse_date_code(raw)
    if (dc) {
      const dd = String(dc.d).padStart(2, '0')
      const mm = String(dc.m).padStart(2, '0')
      return `${dd}-${mm}-${dc.y}`
    }
  }
  const s = String(raw ?? '').trim()
  const dmy = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/)
  if (dmy) return `${dmy[1].padStart(2, '0')}-${dmy[2].padStart(2, '0')}-${dmy[3]}`
  const mon = s.match(/^(\d{1,2})-([A-Za-z]{3,})-(\d{4})$/)
  if (mon) {
    const mm = MONTH_NUM[mon[2].slice(0, 3).toLowerCase()]
    if (mm) return `${mon[1].padStart(2, '0')}-${mm}-${mon[3]}`
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`
  return s
}

/** Invoice / note / doc series: letters, digits, hyphen, slash; max 16. */
export function portalDocNo(raw: string): string {
  return String(raw || '').trim().replace(/[^A-Za-z0-9/-]/g, '').slice(0, 16)
}

function portalPos(place: string, firmState: string): string {
  return posCodeFromPlace(place) || firmState
}

/** Excel UQC "NOS-NUMBERS" → portal "NOS" */
export function shortUqc(uqc: string | undefined | null): string {
  const raw = String(uqc || '').trim().toUpperCase()
  if (!raw) return 'OTH'
  const head = raw.split('-')[0]?.trim()
  return head || 'OTH'
}

export function mapInvoiceTypeToPortal(invoiceType: string | undefined): string {
  const t = String(invoiceType || '').trim().toLowerCase()
  if (!t || t.includes('regular')) return 'R'
  if (t.includes('sez') && t.includes('without')) return 'SEWOP'
  if (t.includes('sez')) return 'SEWP'
  if (t.includes('deemed')) return 'DE'
  if (t.includes('export') && t.includes('without')) return 'EXPWOP'
  if (t.includes('export')) return 'EXPWP'
  return 'R'
}

const DOC_TYP_NUM: Record<string, number> = {
  'Invoices for outward supply': 1,
  'Invoices for inward supply from unregistered person': 2,
  'Revised Invoice': 3,
  'Debit Note': 4,
  'Credit Note': 5,
  'Receipt Voucher': 6,
  'Payment Voucher': 7,
  'Refund Voucher': 8,
  'Delivery Challan for job work': 9,
  'Delivery Challan for supply on approval': 10,
  'Delivery Challan in case of liquid gas': 11,
  'Delivery Challan in cases other than by way of supply (excluding at S no. 9 to 11)': 12,
}

function taxSplit(txval: number, rate: number, inter: boolean) {
  const tax = r2((Math.abs(txval) * rate) / 100) * (txval < 0 ? -1 : 1)
  if (inter) {
    return { txval: r2(txval), rt: rate, iamt: tax, camt: 0, samt: 0, csamt: 0 }
  }
  // Portal RET00047: intra-state CGST and SGST must be exactly equal.
  // An odd paisa is rounded the same way on both sides (1 paisa total drift is allowed).
  const half = r2(Math.abs(tax) / 2) * (tax < 0 ? -1 : 1)
  return { txval: r2(txval), rt: rate, iamt: 0, camt: half, samt: half, csamt: 0 }
}

function isInterPos(pos: string, firmState: string): boolean {
  const p = posCodeFromPlace(pos)
  const f = posCodeFromPlace(firmState)
  if (!p || !f) return false
  return p !== f
}

type ItmDet = ReturnType<typeof taxSplit>
type Itm = { num: number; itm_det: ItmDet }

function portalInvoiceValue(stated: number, itms: Itm[], billNo: string): number {
  const sum = r2(itms.reduce((s, it) => {
    const d = it.itm_det
    return s + d.txval + d.iamt + d.camt + d.samt + d.csamt
  }, 0))
  const value = r2(stated)
  if (Math.abs(value - sum) > 1) {
    throw new Error(`${billNo}: bill value ₹${value} and tax ₹${sum} differ by more than ₹1. JSON was not created.`)
  }
  return value
}

function buildItms(rateRows: { rate: number; taxableValue: number }[], inter: boolean): Itm[] {
  const merged = new Map<number, number>()
  for (const r of rateRows) {
    const rate = Number(r.rate) || 0
    const tx = Number(r.taxableValue) || 0
    if (Math.abs(tx) < 0.005) continue
    merged.set(rate, r2((merged.get(rate) || 0) + tx))
  }
  return [...merged.entries()].map(([rate, taxableValue], idx) => ({
    num: idx + 1,
    itm_det: taxSplit(taxableValue, rate, inter),
  }))
}

function buildB2b(rows: GstrB2BExportRow[], firmState: string) {
  // Group by GSTIN → invoice number → rate lines
  type InvAcc = {
    inum: string
    idt: string
    val: number
    pos: string
    rchrg: string
    inv_typ: string
    rates: { rate: number; taxableValue: number }[]
  }
  const byCtin = new Map<string, Map<string, InvAcc>>()

  for (const row of rows) {
    const ctin = String(row.recipientGstin || '').trim().toUpperCase()
    const billNo = row.invoiceNumber || 'bill'
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(ctin) || !isGstinChecksumValid(ctin)) {
      throw new Error(`${billNo}: GSTIN ${ctin || 'blank'} has an invalid pattern or checksum. JSON was not created.`)
    }
    if (!byCtin.has(ctin)) byCtin.set(ctin, new Map())
    const invMap = byCtin.get(ctin)!
    const key = portalDocNo(row.invoiceNumber)
    if (!key) throw new Error(`${row.invoiceNumber || 'bill'}: invoice number is blank. JSON was not created.`)
    if (!invMap.has(key)) {
      invMap.set(key, {
        inum: key,
        idt: toPortalDate(row.invoiceDate),
        val: r2(row.invoiceValue),
        pos: portalPos(row.placeOfSupply, firmState),
        rchrg: row.reverseCharge || 'N',
        inv_typ: mapInvoiceTypeToPortal(row.invoiceType),
        rates: [],
      })
    }
    const inv = invMap.get(key)!
    inv.rates.push({ rate: row.rate, taxableValue: row.taxableValue })
  }

  const out: Array<{ ctin: string; inv: Array<Record<string, unknown>> }> = []
  for (const [ctin, invMap] of byCtin) {
    const invs = [...invMap.values()]
      .map((inv) => {
        const inter = isInterPos(inv.pos, firmState)
        const itms = buildItms(inv.rates, inter)
        if (!itms.length) throw new Error(`${inv.inum}: has no tax line. JSON was not created.`)
        if (!/^\d{2}-\d{2}-\d{4}$/.test(inv.idt)) {
          throw new Error(`${inv.inum}: has an invalid date (${inv.idt || 'blank'}). JSON was not created.`)
        }
        if (!/^\d{2}$/.test(inv.pos)) throw new Error(`${inv.inum}: has an invalid place of supply. JSON was not created.`)
        return {
          inum: inv.inum,
          idt: inv.idt,
          val: portalInvoiceValue(inv.val, itms, inv.inum),
          pos: inv.pos,
          rchrg: inv.rchrg === 'Y' ? 'Y' : 'N',
          inv_typ: inv.inv_typ,
          itms,
        }
      })
    if (invs.length) out.push({ ctin, inv: invs })
  }
  return out
}

function buildB2cl(rows: GstrB2clExportRow[], firmState: string) {
  type InvAcc = {
    inum: string
    idt: string
    val: number
    rates: { rate: number; taxableValue: number }[]
  }
  const byPos = new Map<string, Map<string, InvAcc>>()

  for (const row of rows) {
    const pos = portalPos(row.placeOfSupply, firmState)
    if (!byPos.has(pos)) byPos.set(pos, new Map())
    const invMap = byPos.get(pos)!
    const key = portalDocNo(row.invoiceNumber)
    if (!key) throw new Error(`${row.invoiceNumber || 'bill'}: invoice number is blank. JSON was not created.`)
    if (!invMap.has(key)) {
      invMap.set(key, {
        inum: key,
        idt: toPortalDate(row.invoiceDate),
        val: r2(row.invoiceValue),
        rates: [],
      })
    }
    invMap.get(key)!.rates.push({ rate: row.rate, taxableValue: row.taxableValue })
  }

  return [...byPos.entries()].map(([pos, invMap]) => ({
    pos,
    inv: [...invMap.values()]
      .map((inv) => {
        const itms = buildItms(inv.rates, true)
        if (!itms.length) throw new Error(`${inv.inum}: has no tax line. JSON was not created.`)
        if (!/^\d{2}-\d{2}-\d{4}$/.test(inv.idt)) {
          throw new Error(`${inv.inum}: has an invalid date (${inv.idt || 'blank'}). JSON was not created.`)
        }
        if (!/^\d{2}$/.test(pos)) throw new Error(`${inv.inum}: has an invalid place of supply. JSON was not created.`)
        return {
          inum: inv.inum,
          idt: inv.idt,
          val: portalInvoiceValue(inv.val, itms, inv.inum),
          itms,
        }
      }),
  })).filter((g) => g.inv.length)
}

function buildB2cs(rows: GstrB2csExportRow[], firmState: string) {
  return rows.flatMap((row) => {
    const pos = portalPos(row.placeOfSupply, firmState)
    if (!/^\d{2}$/.test(pos)) {
      throw new Error(`B2CS place of supply is invalid (${row.placeOfSupply || 'blank'}). JSON was not created.`)
    }
    const inter = isInterPos(pos, firmState)
    const det = taxSplit(row.taxableValue, row.rate, inter)
    if (Math.abs(det.txval) < 0.005) return []
    return [{
      sply_ty: inter ? 'INTER' : 'INTRA',
      pos,
      typ: row.type || 'OE',
      rt: row.rate,
      txval: det.txval,
      iamt: det.iamt,
      camt: det.camt,
      samt: det.samt,
      csamt: det.csamt,
    }]
  })
}

function buildCdnr(rows: GstrCdnrExportRow[], firmState: string) {
  type NtAcc = {
    nt_num: string
    nt_dt: string
    ntty: string
    val: number
    pos: string
    rchrg: string
    inv_typ: string
    rates: { rate: number; taxableValue: number }[]
  }
  const byCtin = new Map<string, Map<string, NtAcc>>()

  for (const row of rows) {
    const ctin = String(row.recipientGstin || '').trim().toUpperCase()
    const noteNo = row.noteNumber || 'note'
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(ctin) || !isGstinChecksumValid(ctin)) {
      throw new Error(`${noteNo}: GSTIN ${ctin || 'blank'} has an invalid pattern or checksum. JSON was not created.`)
    }
    if (!byCtin.has(ctin)) byCtin.set(ctin, new Map())
    const ntMap = byCtin.get(ctin)!
    const key = portalDocNo(row.noteNumber)
    if (!key) throw new Error(`${noteNo}: note number is blank. JSON was not created.`)
    if (!ntMap.has(key)) {
      ntMap.set(key, {
        nt_num: key,
        nt_dt: toPortalDate(row.noteDate),
        ntty: row.noteType,
        val: r2(row.noteValue),
        pos: portalPos(row.placeOfSupply, firmState),
        rchrg: row.reverseCharge || 'N',
        inv_typ: mapInvoiceTypeToPortal(row.noteSupplyType),
        rates: [],
      })
    }
    ntMap.get(key)!.rates.push({ rate: row.rate, taxableValue: row.taxableValue })
  }

  return [...byCtin.entries()].flatMap(([ctin, ntMap]) => {
    const nt = [...ntMap.values()]
      .map((note) => {
        const itms = buildItms(note.rates, isInterPos(note.pos, firmState))
        if (!itms.length) throw new Error(`${note.nt_num}: has no tax line. JSON was not created.`)
        if (!/^\d{2}-\d{2}-\d{4}$/.test(note.nt_dt)) {
          throw new Error(`${note.nt_num}: has an invalid date (${note.nt_dt || 'blank'}). JSON was not created.`)
        }
        if (!/^\d{2}$/.test(note.pos)) throw new Error(`${note.nt_num}: has an invalid place of supply. JSON was not created.`)
        return {
          nt_num: note.nt_num,
          nt_dt: note.nt_dt,
          ntty: note.ntty === 'D' ? 'D' : 'C',
          val: portalInvoiceValue(note.val, itms, note.nt_num),
          pos: note.pos,
          rchrg: note.rchrg === 'Y' ? 'Y' : 'N',
          inv_typ: note.inv_typ,
          itms,
        }
      })
    return nt.length ? [{ ctin, nt }] : []
  })
}

function buildCdnur(rows: GstrCdnurExportRow[], firmState: string) {
  type NtAcc = {
    nt_num: string
    nt_dt: string
    ntty: string
    val: number
    typ: string
    pos: string
    rates: { rate: number; taxableValue: number }[]
  }
  const byNote = new Map<string, NtAcc>()

  for (const row of rows) {
    const key = portalDocNo(row.noteNumber)
    if (!key) throw new Error(`${row.noteNumber || 'note'}: note number is blank. JSON was not created.`)
    if (!byNote.has(key)) {
      const typ = String(row.urType || 'B2CL').toUpperCase()
      byNote.set(key, {
        nt_num: key,
        nt_dt: toPortalDate(row.noteDate),
        ntty: row.noteType,
        val: r2(row.noteValue),
        typ: typ === 'EXPWP' || typ === 'EXPWOP' ? typ : 'B2CL',
        pos: portalPos(row.placeOfSupply, firmState),
        rates: [],
      })
    }
    byNote.get(key)!.rates.push({ rate: row.rate, taxableValue: row.taxableValue })
  }

  return [...byNote.values()].flatMap((nt) => {
    const itms = buildItms(nt.rates, true)
    if (!itms.length) throw new Error(`${nt.nt_num}: has no tax line. JSON was not created.`)
    if (!/^\d{2}-\d{2}-\d{4}$/.test(nt.nt_dt)) {
      throw new Error(`${nt.nt_num}: has an invalid date (${nt.nt_dt || 'blank'}). JSON was not created.`)
    }
    if (!/^\d{2}$/.test(nt.pos)) throw new Error(`${nt.nt_num}: has an invalid place of supply. JSON was not created.`)
    return [{
      nt_num: nt.nt_num,
      nt_dt: nt.nt_dt,
      ntty: nt.ntty === 'D' ? 'D' : 'C',
      val: portalInvoiceValue(nt.val, itms, nt.nt_num),
      typ: nt.typ,
      pos: nt.pos,
      itms,
    }]
  })
}

function equalHalf(cgst: number, sgst: number, igst: number): { camt: number; samt: number } {
  if (r2(igst) !== 0) return { camt: 0, samt: 0 }
  const half = r2(Math.abs(r2(cgst) + r2(sgst)) / 2) * (cgst + sgst < 0 ? -1 : 1)
  return { camt: half, samt: half }
}

function hsnDesc(raw: string): string {
  const s = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 30)
  return s || 'Goods'
}

function buildHsnBlock(rows: GstrHsnExportRow[]) {
  const out: Array<Record<string, string | number>> = []
  for (const row of rows) {
    const hsn = String(row.hsn || '').replace(/\D/g, '')
    if (!/^\d{4}$|^\d{6}$|^\d{8}$/.test(hsn)) {
      throw new Error(`HSN ${row.hsn || 'blank'} is invalid. Use 4, 6, or 8 digits. JSON was not created.`)
    }
    out.push({
      num: out.length + 1,
      hsn_sc: hsn,
      desc: hsnDesc(row.description),
      uqc: shortUqc(row.uqc),
      qty: r2(row.totalQuantity),
      rt: Number(row.rate) || 0,
      txval: r2(row.taxableValue),
      iamt: r2(row.igst),
      camt: equalHalf(row.cgst, row.sgst, row.igst).camt,
      samt: equalHalf(row.cgst, row.sgst, row.igst).samt,
      csamt: typeof row.cess === 'number' ? r2(row.cess) : 0,
    })
  }
  return out
}

function buildDocIssue(rows: GstrDocsExportRow[]) {
  const grouped = new Map<number, Array<Record<string, string | number>>>()
  for (const row of rows) {
    const from = portalDocNo(row.srFrom)
    const to = portalDocNo(row.srTo)
    if (!from || !to) continue
    const doc_num = DOC_TYP_NUM[row.nature]
    if (!doc_num) continue
    const cancel = row.cancelled || 0
    const totnum = row.totalNumber || 0
    const docs = grouped.get(doc_num) || []
    docs.push({
      num: docs.length + 1,
      from,
      to,
      totnum,
      cancel,
      net_issue: Math.max(0, totnum - cancel),
    })
    grouped.set(doc_num, docs)
  }
  return {
    doc_det: [...grouped.entries()].map(([doc_num, docs]) => ({ doc_num, docs })),
  }
}

export interface Gstr1PortalJson {
  gstin: string
  fp: string
  b2b?: ReturnType<typeof buildB2b>
  b2cl?: ReturnType<typeof buildB2cl>
  b2cs?: ReturnType<typeof buildB2cs>
  cdnr?: ReturnType<typeof buildCdnr>
  cdnur?: ReturnType<typeof buildCdnur>
  hsn?: { hsn_b2b?: ReturnType<typeof buildHsnBlock>; hsn_b2c?: ReturnType<typeof buildHsnBlock> }
  doc_issue?: ReturnType<typeof buildDocIssue>
}

/** Build portal-ready GSTR-1 JSON from the same payload used for Excel V2.2. */
export function buildGstr1PortalJson(
  payload: Gstr1ExportPayload,
  opts: { gstin: string; period: string },
): Gstr1PortalJson {
  const gstin = String(opts.gstin || '').trim().toUpperCase()
  const fp = periodToGstrFp(opts.period)
  const firmState = gstin.slice(0, 2)

  const json: Gstr1PortalJson = { gstin, fp }

  const b2b = buildB2b(payload.b2b, firmState)
  if (b2b.length) json.b2b = b2b

  const b2cl = buildB2cl(payload.b2cl, firmState)
  if (b2cl.length) json.b2cl = b2cl

  const b2cs = buildB2cs(payload.b2cs, firmState)
  if (b2cs.length) json.b2cs = b2cs

  const cdnr = buildCdnr(payload.cdnr, firmState)
  if (cdnr.length) json.cdnr = cdnr

  const cdnur = buildCdnur(payload.cdnur, firmState)
  if (cdnur.length) json.cdnur = cdnur

  const hsn_b2b = buildHsnBlock(payload.hsnB2b)
  const hsn_b2c = buildHsnBlock(payload.hsnB2c)
  if (hsn_b2b.length || hsn_b2c.length) {
    json.hsn = {}
    if (hsn_b2b.length) json.hsn.hsn_b2b = hsn_b2b
    if (hsn_b2c.length) json.hsn.hsn_b2c = hsn_b2c
  }

  if (payload.docs.length) json.doc_issue = buildDocIssue(payload.docs)

  return json
}

function sheetRows(wb: XLSX.WorkBook, name: string): unknown[][] {
  const ws = wb.Sheets[name]
  if (!ws) return []
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }) as unknown[][]
}

function dataRows(aoa: unknown[][]): unknown[][] {
  // V2.2 layout: title, blank, blank, headers at row 4 (index 3), data from row 5
  if (aoa.length <= 4) return []
  return aoa.slice(4).filter((r) => r.some((c) => String(c ?? '').trim() !== ''))
}

/** Parse our generated V2.2 workbook back into Gstr1ExportPayload (Excel → JSON path). */
export function gstr1PayloadFromWorkbook(wb: XLSX.WorkBook): Gstr1ExportPayload {
  const b2b: GstrB2BExportRow[] = dataRows(sheetRows(wb, 'b2b,sez,de')).map((r) => ({
    recipientGstin: String(r[0] || ''),
    receiverName: String(r[1] || ''),
    invoiceNumber: String(r[2] || ''),
    invoiceDate: toPortalDate(r[3] as string | number | Date),
    invoiceValue: Number(r[4]) || 0,
    placeOfSupply: String(r[5] || ''),
    reverseCharge: (String(r[6] || 'N').toUpperCase() === 'Y' ? 'Y' : 'N') as 'Y' | 'N',
    applicableTaxRatePct: String(r[7] || ''),
    invoiceType: String(r[8] || 'Regular B2B'),
    ecommerceGstin: String(r[9] || ''),
    rate: Number(r[10]) || 0,
    taxableValue: Number(r[11]) || 0,
    cessAmount: r[12] === '' || r[12] == null ? '' : Number(r[12]) || 0,
  }))

  const b2cl: GstrB2clExportRow[] = dataRows(sheetRows(wb, 'b2cl')).map((r) => ({
    invoiceNumber: String(r[0] || ''),
    invoiceDate: toPortalDate(r[1] as string | number | Date),
    invoiceValue: Number(r[2]) || 0,
    placeOfSupply: String(r[3] || ''),
    applicableTaxRatePct: String(r[4] || ''),
    rate: Number(r[5]) || 0,
    taxableValue: Number(r[6]) || 0,
    cessAmount: r[7] === '' || r[7] == null ? '' : Number(r[7]) || 0,
    ecommerceGstin: String(r[8] || ''),
  }))

  const b2cs: GstrB2csExportRow[] = dataRows(sheetRows(wb, 'b2cs')).map((r) => ({
    type: (String(r[0] || 'OE').toUpperCase() === 'E' ? 'E' : 'OE') as 'OE' | 'E',
    placeOfSupply: String(r[1] || ''),
    applicableTaxRatePct: String(r[2] || ''),
    rate: Number(r[3]) || 0,
    taxableValue: Number(r[4]) || 0,
    cessAmount: r[5] === '' || r[5] == null ? '' : Number(r[5]) || 0,
    ecommerceGstin: String(r[6] || ''),
  }))

  const mapHsn = (name: string): GstrHsnExportRow[] =>
    dataRows(sheetRows(wb, name)).map((r) => ({
      hsn: String(r[0] || ''),
      description: String(r[1] || ''),
      uqc: String(r[2] || ''),
      totalQuantity: Number(r[3]) || 0,
      totalValue: Number(r[4]) || 0,
      rate: Number(r[5]) || 0,
      taxableValue: Number(r[6]) || 0,
      igst: Number(r[7]) || 0,
      cgst: Number(r[8]) || 0,
      sgst: Number(r[9]) || 0,
      cess: r[10] === '' || r[10] == null ? '' : Number(r[10]) || 0,
    }))

  const docs: GstrDocsExportRow[] = dataRows(sheetRows(wb, 'docs')).map((r) => ({
    nature: String(r[0] || ''),
    srFrom: String(r[1] || ''),
    srTo: String(r[2] || ''),
    totalNumber: Number(r[3]) || 0,
    cancelled: Number(r[4]) || 0,
  }))

  const cdnr: GstrCdnrExportRow[] = dataRows(sheetRows(wb, 'cdnr')).map((r) => ({
    recipientGstin: String(r[0] || ''),
    receiverName: String(r[1] || ''),
    noteNumber: String(r[2] || ''),
    noteDate: toPortalDate(r[3] as string | number | Date),
    noteType: (String(r[4] || 'C').toUpperCase() === 'D' ? 'D' : 'C') as 'C' | 'D',
    placeOfSupply: String(r[5] || ''),
    reverseCharge: (String(r[6] || 'N').toUpperCase() === 'Y' ? 'Y' : 'N') as 'Y' | 'N',
    noteSupplyType: String(r[7] || 'Regular B2B'),
    noteValue: Number(r[8]) || 0,
    applicableTaxRatePct: String(r[9] || ''),
    rate: Number(r[10]) || 0,
    taxableValue: Number(r[11]) || 0,
    cessAmount: r[12] === '' || r[12] == null ? '' : Number(r[12]) || 0,
  }))

  const cdnur: GstrCdnurExportRow[] = dataRows(sheetRows(wb, 'cdnur')).map((r) => ({
    urType: String(r[0] || 'B2CL'),
    noteNumber: String(r[1] || ''),
    noteDate: toPortalDate(r[2] as string | number | Date),
    noteType: (String(r[3] || 'C').toUpperCase() === 'D' ? 'D' : 'C') as 'C' | 'D',
    placeOfSupply: String(r[4] || ''),
    noteValue: Number(r[5]) || 0,
    applicableTaxRatePct: String(r[6] || ''),
    rate: Number(r[7]) || 0,
    taxableValue: Number(r[8]) || 0,
    cessAmount: r[9] === '' || r[9] == null ? '' : Number(r[9]) || 0,
  }))

  return {
    b2b,
    b2cl,
    b2cs,
    hsnB2b: mapHsn('hsn(b2b)'),
    hsnB2c: mapHsn('hsn(b2c)'),
    docs,
    cdnr,
    cdnur,
  }
}

/** Infer YYYY-MM from filename like GSTR1_GSTIN_202610_V2.2.xlsx or from fp. */
export function periodFromGstrFilename(name: string): string {
  const m = String(name || '').match(/_(\d{6})_/)
  if (!m) return ''
  const yyyymm = m[1]
  return `${yyyymm.slice(0, 4)}-${yyyymm.slice(4, 6)}`
}

export function gstinFromGstrFilename(name: string): string {
  const m = String(name || '').match(/GSTR1_([A-Z0-9]{15})_/i)
  return m ? m[1].toUpperCase() : ''
}

/** Convert our GSTR-1 Excel workbook buffer/file → portal JSON object. */
export function gstr1PortalJsonFromExcel(
  data: ArrayBuffer | Uint8Array,
  opts?: { gstin?: string; period?: string; fileName?: string },
): Gstr1PortalJson {
  const wb = XLSX.read(data, { type: 'array' })
  const payload = gstr1PayloadFromWorkbook(wb)
  const gstin = (opts?.gstin || gstinFromGstrFilename(opts?.fileName || '')).toUpperCase()
  const period = opts?.period || periodFromGstrFilename(opts?.fileName || '')
  if (!gstin) throw new Error('GSTIN missing — pass gstin or use GSTR1_<GSTIN>_<YYYYMM>_ filename')
  if (!period) throw new Error('Period missing — pass period YYYY-MM or use _YYYYMM_ in filename')
  return buildGstr1PortalJson(payload, { gstin, period })
}

export function downloadJsonFile(fileName: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoking immediately cancels the download in several browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}
