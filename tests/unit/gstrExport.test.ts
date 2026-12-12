import { describe, expect, it } from 'vitest'
import {
  B2CL_INVOICE_THRESHOLD,
  buildGstr1ExportPayload,
  buildGstr1WorkbookFromPayload,
  buildGstrB2BExportRows,
  buildGstrB2clExportRows,
  buildGstrB2csExportRows,
  buildGstrDocsExportRows,
  buildGstrHsnB2BExportRows,
  buildGstrHsnB2CExportRows,
  exportHsnCode,
  formatGstrInvoiceDate,
  formatPlaceOfSupply,
  invoiceHsnLineTaxables,
  isB2clInvoice,
  periodMonthBounds,
  reviewGstr1Json,
  gstrBillHistoryLabel,
  toGstrUqc,
} from '@/services/gstrExport'
import type { Invoice } from '@/types/models'

function makeInvoice(partial: Partial<Invoice> & Pick<Invoice, 'id'>): Invoice {
  return {
    firm_id: 'f1',
    doc_type: 'INVOICE',
    bill_no: 'INV-1',
    date: '2026-05-27',
    party_id: 'p1',
    party_name: 'Buyer Ltd',
    party_snapshot: { gst: '05AFAPH7995A1ZM', is_consumer: false },
    gst_type: 'intra',
    items: [],
    sub: 0,
    total_tax: 0,
    round_off: 0,
    grand_total: 0,
    amt_paid: 0,
    pay_status: 'UNPAID',
    notes: '',
    created_at: '',
    updated_at: '',
    is_deleted: false,
    ...partial,
  }
}

describe('formatGstrInvoiceDate', () => {
  it('formats ISO date as dd-MMM-yyyy', () => {
    expect(formatGstrInvoiceDate('2026-05-27')).toBe('27-May-2026')
  })
})

describe('formatPlaceOfSupply', () => {
  it('uses buyer GSTIN state code and name', () => {
    const inv = makeInvoice({
      id: '1',
      party_snapshot: { gst: '09AHNPR9960N1Z3', is_consumer: false },
    })
    expect(formatPlaceOfSupply(inv)).toBe('09-Uttar Pradesh')
  })
})

describe('periodMonthBounds', () => {
  it('returns first and last day of month', () => {
    expect(periodMonthBounds('2026-05')).toEqual({ from: '2026-05-01', to: '2026-05-31' })
  })
})

describe('buildGstrB2BExportRows', () => {
  it('exports one row per tax rate for B2B invoices', () => {
    const inv = makeInvoice({
      id: '1',
      bill_no: 'INV-0003',
      grand_total: 17454,
      sub: 16622.5,
      total_tax: 831.5,
      taxBuckets: { 5: { taxable: 16622.5, tax: 831.12 } },
      items: [{ item_id: null, name: 'Paper', hsn: '4707', qty: 1090, unit: 'KG', rate: 15.25, gst: 5 }],
    })
    const rows = buildGstrB2BExportRows([inv])
    expect(rows).toHaveLength(1)
    expect(rows[0].recipientGstin).toBe('05AFAPH7995A1ZM')
    expect(rows[0].invoiceNumber).toBe('INV-0003')
    expect(rows[0].invoiceDate).toBe('27-May-2026')
    expect(rows[0].invoiceValue).toBe(17454)
    expect(rows[0].rate).toBe(5)
    expect(rows[0].taxableValue).toBe(16622.5)
    expect(rows[0].invoiceType).toBe('Regular B2B')
  })

  it('skips B2C / consumer invoices', () => {
    const b2c = makeInvoice({
      id: '2',
      party_snapshot: { is_consumer: true },
    })
    expect(buildGstrB2BExportRows([b2c])).toHaveLength(0)
  })
})

describe('exportHsnCode', () => {
  it('keeps 4, 6, or 8 digit HSN and never emits NA', () => {
    expect(exportHsnCode('48191010')).toBe('48191010')
    expect(exportHsnCode('481910')).toBe('481910')
    expect(exportHsnCode('4819')).toBe('4819')
    expect(exportHsnCode('NA')).toBe('')
    expect(exportHsnCode('')).toBe('')
    expect(exportHsnCode(null)).toBe('')
  })
})

describe('buildGstrHsnB2BExportRows', () => {
  it('aggregates HSN with CGST/SGST for intra-state and V2.2 rate-before-taxable shape', () => {
    const inv = makeInvoice({
      id: '1',
      gst_type: 'intra',
      items: [{ item_id: null, name: 'Paper', hsn: '4707', qty: 100, unit: 'KG', rate: 100, gst: 5 }],
    })
    const rows = buildGstrHsnB2BExportRows([inv])
    expect(rows).toHaveLength(1)
    expect(rows[0].hsn).toBe('4707')
    expect(rows[0].uqc).toBe(toGstrUqc('KG'))
    expect(rows[0].taxableValue).toBe(10000)
    expect(rows[0].rate).toBe(5)
    expect(rows[0].cgst).toBe(250)
    expect(rows[0].sgst).toBe(250)
    expect(rows[0].igst).toBe(0)
    expect(rows[0].totalValue).toBe(10500)
  })

  it('uses IGST for inter-state', () => {
    const inv = makeInvoice({
      id: '2',
      gst_type: 'inter',
      items: [{ item_id: null, name: 'Boxes', hsn: '48191010', qty: 10, unit: 'NOS', rate: 1000, gst: 5 }],
    })
    const rows = buildGstrHsnB2BExportRows([inv])
    expect(rows[0].hsn).toBe('48191010')
    expect(rows[0].igst).toBe(500)
    expect(rows[0].cgst).toBe(0)
    expect(rows[0].sgst).toBe(0)
  })

  it('nets registered-buyer credit notes into hsn(b2b)', () => {
    const inv = makeInvoice({
      id: '1',
      items: [{ item_id: null, name: 'Paper', hsn: '4707', qty: 100, unit: 'KG', rate: 100, gst: 5 }],
    })
    const cn = makeInvoice({
      id: 'cn',
      bill_no: 'CN-1',
      doc_type: 'CREDIT_NOTE',
      items: [{ item_id: null, name: 'Paper', hsn: '4707', qty: 10, unit: 'KG', rate: 100, gst: 5 }],
    })
    const rows = buildGstrHsnB2BExportRows([inv, cn])
    expect(rows).toHaveLength(1)
    expect(rows[0].taxableValue).toBe(9000)
    expect(rows[0].totalQuantity).toBe(90)
    expect(rows[0].cgst + rows[0].sgst).toBe(450)
  })
})

describe('Table 12 B2C / CDNUR HSN tie-out', () => {
  it('keeps small intra-state unregistered credit notes out of CDNUR and in hsn(b2c)', () => {
    const cn = makeInvoice({
      id: 'cn-b2c',
      bill_no: 'CN-U1',
      doc_type: 'CREDIT_NOTE',
      party_snapshot: { is_consumer: true, state: '05' },
      ship: { name: '', phone: '', addr: '', city: '', pin: '', email: '', gstin: '', state: '05' },
      gst_type: 'intra',
      grand_total: 15.75,
      sub: 15,
      total_tax: 0.75,
      taxBuckets: { 5: { taxable: 15, tax: 0.75 } },
      items: [{ item_id: null, name: 'Corrugated box', hsn: '4819', qty: 1, unit: 'NOS', rate: 15, gst: 5 }],
    })
    const payload = buildGstr1ExportPayload([cn])
    expect(payload.cdnur).toHaveLength(0)
    expect(payload.b2cs).toHaveLength(1)
    expect(payload.b2cs[0].taxableValue).toBe(-15)
    expect(payload.hsnB2c).toHaveLength(1)
    expect(payload.hsnB2c[0].hsn).toBe('4819')
    expect(payload.hsnB2c[0].taxableValue).toBe(-15)
    expect(payload.hsnB2b).toHaveLength(0)
  })

  it('puts taxBuckets-only B2C amounts into hsn(b2c) so sheets and Table 12 share the same taxable', () => {
    const inv = makeInvoice({
      id: 'b2c-tb',
      party_snapshot: { is_consumer: true, state: '05' },
      ship: { name: '', phone: '', addr: '', city: '', pin: '', email: '', gstin: '', state: '05' },
      gst_type: 'intra',
      grand_total: 15.75,
      sub: 15,
      items: [],
      taxBuckets: { 5: { taxable: 15, tax: 0.75 } },
    })
    const payload = buildGstr1ExportPayload([inv])
    const b2csTaxable = payload.b2cs.reduce((s, r) => s + r.taxableValue, 0)
    const hsnTaxable = payload.hsnB2c.reduce((s, r) => s + r.taxableValue, 0)
    expect(b2csTaxable).toBe(15)
    expect(hsnTaxable).toBe(15)
  })

  it('aligns B2CS taxable with hsn(b2c) after invoice discount', () => {
    const inv = makeInvoice({
      id: 'b2c-disc',
      party_snapshot: { is_consumer: true, state: '05' },
      ship: { name: '', phone: '', addr: '', city: '', pin: '', email: '', gstin: '', state: '05' },
      gst_type: 'intra',
      discount_amount: 15,
      sub: 1015,
      grand_total: 1050,
      taxBuckets: { 5: { taxable: 1000, tax: 50 } },
      items: [{ item_id: null, name: 'Box', hsn: '4819', qty: 1015, unit: 'NOS', rate: 1, gst: 5 }],
    })
    const lines = invoiceHsnLineTaxables(inv)
    expect(lines[0].taxable).toBe(1000)
    const payload = buildGstr1ExportPayload([inv])
    const b2csTaxable = payload.b2cs.reduce((s, r) => s + r.taxableValue, 0)
    const hsnTaxable = payload.hsnB2c.reduce((s, r) => s + r.taxableValue, 0)
    expect(b2csTaxable).toBe(1000)
    expect(hsnTaxable).toBe(1000)
    expect(payload.hsnB2c[0].hsn).toBe('4819')
  })

  it('keeps CGST and SGST exactly equal on an odd-paisa tax', () => {
    const inv = makeInvoice({
      id: 'odd',
      party_snapshot: { is_consumer: true, state: '05' },
      ship: { name: '', phone: '', addr: '', city: '', pin: '', email: '', gstin: '', state: '05' },
      gst_type: 'intra',
      items: [
        { item_id: null, name: 'A', hsn: '4819', qty: 1, unit: 'NOS', rate: 10.1, gst: 5 },
        { item_id: null, name: 'B', hsn: '4819', qty: 1, unit: 'NOS', rate: 10.1, gst: 5 },
        { item_id: null, name: 'C', hsn: '4819', qty: 1, unit: 'NOS', rate: 10.1, gst: 5 },
      ],
    })
    const rows = buildGstrHsnB2CExportRows([inv])
    expect(rows).toHaveLength(1)
    expect(rows[0].cgst).toBe(rows[0].sgst)
    expect(rows[0].cgst).toBe(0.77)
  })
})

describe('B2C sheets', () => {
  it('aggregates small B2C into b2cs by POS + rate', () => {
    const inv = makeInvoice({
      id: 'c1',
      party_snapshot: { is_consumer: true, state: '05' },
      ship: { name: '', phone: '', addr: '', city: '', pin: '', email: '', gstin: '', state: '05' },
      gst_type: 'intra',
      grand_total: 5000,
      taxBuckets: { 5: { taxable: 4762, tax: 238 } },
    })
    const rows = buildGstrB2csExportRows([inv])
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].type).toBe('OE')
    expect(rows[0].rate).toBe(5)
    expect(rows[0].taxableValue).toBe(4762)
  })

  it('routes interstate B2C above ₹1 lakh to b2cl, and ₹1 lakh or below to b2cs', () => {
    const above = makeInvoice({
      id: 'c2',
      party_snapshot: { is_consumer: true },
      gst_type: 'inter',
      grand_total: B2CL_INVOICE_THRESHOLD + 1,
      bill_no: 'INV-L1',
      taxBuckets: { 18: { taxable: 85000, tax: 15300 } },
    })
    const atLimit = makeInvoice({
      id: 'c3',
      party_snapshot: { is_consumer: true },
      gst_type: 'inter',
      grand_total: B2CL_INVOICE_THRESHOLD,
      bill_no: 'INV-L2',
      taxBuckets: { 5: { taxable: 95238, tax: 4762 } },
    })
    expect(isB2clInvoice(above)).toBe(true)
    expect(buildGstrB2clExportRows([above])).toHaveLength(1)
    expect(buildGstrB2csExportRows([above])).toHaveLength(0)
    expect(isB2clInvoice(atLimit)).toBe(false)
    expect(buildGstrB2csExportRows([atLimit])).toHaveLength(1)
  })
})

describe('buildGstr1WorkbookFromPayload', () => {
  it('creates official V2.2 sheet names with headers on row 4', () => {
    const inv = makeInvoice({
      id: '1',
      taxBuckets: { 5: { taxable: 1000, tax: 50 } },
      grand_total: 1050,
      items: [{ item_id: null, name: 'Paper', hsn: '4707', qty: 10, unit: 'KG', rate: 100, gst: 5 }],
    })
    const payload = buildGstr1ExportPayload([inv])
    const wb = buildGstr1WorkbookFromPayload(payload)
    expect(wb.SheetNames).toEqual(
      expect.arrayContaining(['b2b,sez,de', 'b2cs', 'b2cl', 'hsn(b2b)', 'hsn(b2c)', 'docs', 'cdnr', 'cdnur']),
    )
    const b2b = wb.Sheets['b2b,sez,de']
    expect(b2b.A4.v).toBe('GSTIN/UIN of Recipient')
    expect(b2b.K4.v).toBe('Rate')
    const hsn = wb.Sheets['hsn(b2b)']
    expect(hsn.F4.v).toBe('Rate')
    expect(hsn.G4.v).toBe('Taxable Value')
  })
})

describe('buildGstrDocsExportRows / Table 13 cancelled', () => {
  it('counts soft-deleted invoices as Cancelled and keeps them out of B2B', () => {
    const active = makeInvoice({
      id: 'a',
      bill_no: 'INV-0001',
      taxBuckets: { 5: { taxable: 1000, tax: 50 } },
      grand_total: 1050,
    })
    const cancelled = makeInvoice({
      id: 'c',
      bill_no: 'INV-0002',
      is_deleted: true,
      taxBuckets: { 5: { taxable: 500, tax: 25 } },
      grand_total: 525,
    })
    const later = makeInvoice({
      id: 'b',
      bill_no: 'INV-0003',
      taxBuckets: { 5: { taxable: 800, tax: 40 } },
      grand_total: 840,
    })
    const docs = buildGstrDocsExportRows([active, cancelled, later])
    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      nature: 'Invoices for outward supply',
      srFrom: 'INV-0001',
      srTo: 'INV-0003',
      totalNumber: 3,
      cancelled: 1,
    })
    const payload = buildGstr1ExportPayload([active, cancelled, later])
    expect(payload.b2b.every((r) => r.invoiceNumber !== 'INV-0002')).toBe(true)
    expect(payload.b2b.map((r) => r.invoiceNumber).sort()).toEqual(['INV-0001', 'INV-0003'])
    expect(payload.docs[0].cancelled).toBe(1)
  })

  it('counts cancelled_at (visible cancel) in Table 13 and excludes from B2B', () => {
    const liveCancel = makeInvoice({
      id: 'x',
      bill_no: 'INV-0010',
      cancelled_at: '2026-05-20T10:00:00.000Z',
      taxBuckets: { 5: { taxable: 100, tax: 5 } },
      grand_total: 105,
    })
    const active = makeInvoice({
      id: 'y',
      bill_no: 'INV-0011',
      taxBuckets: { 5: { taxable: 200, tax: 10 } },
      grand_total: 210,
    })
    const payload = buildGstr1ExportPayload([liveCancel, active])
    expect(payload.docs[0]).toMatchObject({
      srFrom: 'INV-0010',
      srTo: 'INV-0011',
      totalNumber: 2,
      cancelled: 1,
    })
    expect(payload.b2b.map((r) => r.invoiceNumber)).toEqual(['INV-0011'])
  })

  it('still emits docs when the period has only cancelled invoices', () => {
    const onlyCancelled = makeInvoice({
      id: 'x',
      bill_no: 'INV-0005',
      is_deleted: true,
    })
    const payload = buildGstr1ExportPayload([onlyCancelled])
    expect(payload.b2b).toHaveLength(0)
    expect(payload.b2cs).toHaveLength(0)
    expect(payload.docs).toEqual([
      {
        nature: 'Invoices for outward supply',
        srFrom: 'INV-0005',
        srTo: 'INV-0005',
        totalNumber: 1,
        cancelled: 1,
      },
    ])
  })

  it('separates Credit Note and Debit Note natures and counts cancelled notes', () => {
    const cn = makeInvoice({
      id: 'cn1',
      bill_no: 'CN-0001',
      doc_type: 'CREDIT_NOTE',
    })
    const cnDel = makeInvoice({
      id: 'cn2',
      bill_no: 'CN-0002',
      doc_type: 'CREDIT_NOTE',
      is_deleted: true,
    })
    const dn = makeInvoice({
      id: 'dn1',
      bill_no: 'DN-0001',
      doc_type: 'DEBIT_NOTE',
    })
    const docs = buildGstrDocsExportRows([cn, cnDel, dn])
    expect(docs).toEqual([
      {
        nature: 'Credit Note',
        srFrom: 'CN-0001',
        srTo: 'CN-0002',
        totalNumber: 2,
        cancelled: 1,
      },
      {
        nature: 'Debit Note',
        srFrom: 'DN-0001',
        srTo: 'DN-0001',
        totalNumber: 1,
        cancelled: 0,
      },
    ])
  })

  it('lists job-work delivery challans in Table 13 and keeps them out of B2B', () => {
    const sale = makeInvoice({
      id: 'inv1',
      bill_no: 'INV-0001',
      taxBuckets: { 5: { taxable: 1000, tax: 50 } },
      grand_total: 1050,
    })
    const challan = makeInvoice({
      id: 'dc1',
      bill_no: 'DC-0001',
      doc_type: 'DELIVERY_CHALLAN',
      taxBuckets: { 5: { taxable: 400, tax: 20 } },
      grand_total: 420,
    })
    const docs = buildGstrDocsExportRows([sale, challan])
    expect(docs.map((r) => r.nature)).toEqual([
      'Invoices for outward supply',
      'Delivery Challan for job work',
    ])
    expect(docs[1]).toMatchObject({
      srFrom: 'DC-0001',
      srTo: 'DC-0001',
      totalNumber: 1,
      cancelled: 0,
    })
    const payload = buildGstr1ExportPayload([sale, challan])
    expect(payload.b2b.map((r) => r.invoiceNumber)).toEqual(['INV-0001'])
  })

  it('starts a new Table 13 row when the number prefix changes', () => {
    const inv = makeInvoice({ id: 'a', bill_no: 'INV-0001' })
    const bill = makeInvoice({ id: 'b', bill_no: 'BILL-9' })
    const docs = buildGstrDocsExportRows([inv, bill])
    expect(docs).toEqual([
      {
        nature: 'Invoices for outward supply',
        srFrom: 'BILL-9',
        srTo: 'BILL-9',
        totalNumber: 1,
        cancelled: 0,
      },
      {
        nature: 'Invoices for outward supply',
        srFrom: 'INV-0001',
        srTo: 'INV-0001',
        totalNumber: 1,
        cancelled: 0,
      },
    ])
  })
})

describe('reviewGstr1Json', () => {
  function bill(over: Partial<Invoice> & Pick<Invoice, 'id' | 'bill_no'>): Invoice {
    return makeInvoice({
      party_snapshot: { gst: '05AAWCS6317D1Z6', is_consumer: false, state: '05' },
      gst_type: 'intra',
      grand_total: 105,
      sub: 100,
      total_tax: 5,
      taxBuckets: { 5: { taxable: 100, tax: 5 } },
      items: [{ item_id: null, name: 'Box', hsn: '4819', qty: 1, unit: 'NOS', rate: 100, gst: 5 }],
      ...over,
    })
  }

  it('blocks a bad GSTIN checksum and a value gap, and keeps the good bill', () => {
    const review = reviewGstr1Json([
      bill({ id: 'ok', bill_no: 'INV-0001' }),
      bill({
        id: 'badgst',
        bill_no: 'INV-0002',
        party_snapshot: { gst: '05AAWCS6317D1Z0', is_consumer: false, state: '05' },
      }),
      bill({ id: 'badval', bill_no: 'INV-0003', grand_total: 500 }),
    ])
    expect(review.ok).toBe(false)
    expect(review.included).toBe(1)
    expect(review.blocked.map((row) => row.billNo).sort()).toEqual(['INV-0002', 'INV-0003'])
    expect(review.checks.find((c) => c.label === 'GSTIN checksum')?.ok).toBe(false)
    expect(review.checks.find((c) => c.label === 'Bill value vs tax')?.ok).toBe(false)
    expect(review.checks.find((c) => c.label === 'CGST = SGST')?.ok).toBe(true)
    expect(review.checks.find((c) => c.label === 'HSN vs invoices')?.ok).toBe(true)
  })

  it('blocks a blank or odd-length HSN with the bill number', () => {
    const review = reviewGstr1Json([
      bill({
        id: 'hsn',
        bill_no: 'INV-0004',
        items: [{ item_id: null, name: 'Box', hsn: '48191', qty: 1, unit: 'NOS', rate: 100, gst: 5 }],
      }),
    ])
    expect(review.ok).toBe(false)
    expect(review.included).toBe(0)
    expect(review.blocked[0].billNo).toBe('INV-0004')
    expect(review.blocked[0].reason).toContain('48191')
  })
})

describe('gstrBillHistoryLabel', () => {
  function bill(over: Partial<Invoice> & Pick<Invoice, 'id'>): Invoice {
    return makeInvoice({
      bill_no: 'INV-1',
      party_snapshot: { gst: '05AAWCS6317D1Z6', is_consumer: false, state: '05' },
      gst_type: 'intra',
      grand_total: 105,
      sub: 100,
      total_tax: 5,
      items: [{ item_id: null, name: 'Box', hsn: '4819', qty: 1, unit: 'NOS', rate: 100, gst: 5 }],
      ...over,
    })
  }

  it('labels B2B, B2CL, B2CS, notes, challan, and blocks a bad bill', () => {
    expect(gstrBillHistoryLabel(bill({ id: 'b2b' }))).toMatchObject({
      section: 'B2B',
      inJson: true,
      text: 'B2B',
    })
    expect(gstrBillHistoryLabel(bill({
      id: 'bos',
      doc_type: 'BILL_OF_SUPPLY',
    })).section).toBe('B2B')

    const b2cl = gstrBillHistoryLabel(bill({
      id: 'b2cl',
      bill_no: 'INV-L',
      party_snapshot: { is_consumer: true, state: '09' },
      gst_type: 'inter',
      grand_total: 118000,
      items: [{ item_id: null, name: 'Box', hsn: '48191010', qty: 1, unit: 'NOS', rate: 100000, gst: 18 }],
    }))
    expect(b2cl.section).toBe('B2CL')
    expect(b2cl.text).toBe('B2C')
    expect(b2cl.inJson).toBe(true)

    const b2cs = gstrBillHistoryLabel(bill({
      id: 'b2cs',
      party_snapshot: { is_consumer: true, state: '05' },
    }))
    expect(b2cs.section).toBe('B2CS')
    expect(b2cs.text).toBe('B2C')

    expect(gstrBillHistoryLabel(bill({ id: 'cn', doc_type: 'CREDIT_NOTE' }))).toMatchObject({
      section: 'Note',
      noteKind: 'CDNR',
      inJson: true,
    })
    expect(gstrBillHistoryLabel(bill({
      id: 'cdnur',
      doc_type: 'DEBIT_NOTE',
      party_snapshot: { is_consumer: true, state: '09' },
      gst_type: 'inter',
      grand_total: 118000,
      items: [{ item_id: null, name: 'Box', hsn: '48191010', qty: 1, unit: 'NOS', rate: 100000, gst: 18 }],
    })).noteKind).toBe('CDNUR')
    expect(gstrBillHistoryLabel(bill({
      id: 'small-cn',
      doc_type: 'CREDIT_NOTE',
      party_snapshot: { is_consumer: true, state: '05' },
    })).noteKind).toBe('B2CS')

    const challan = gstrBillHistoryLabel(bill({ id: 'dc', doc_type: 'DELIVERY_CHALLAN' }))
    expect(challan.section).toBe('Challan')
    expect(challan.inJson).toBe(false)
    expect(challan.text).toBe('Challan')

    const cancelled = gstrBillHistoryLabel(bill({ id: 'cx', cancelled_at: '2026-06-01' }))
    expect(cancelled.section).toBe('B2B')
    expect(cancelled.inJson).toBe(false)
    expect(cancelled.reason).toContain('Cancelled')

    const bad = gstrBillHistoryLabel(bill({
      id: 'bad',
      items: [{ item_id: null, name: 'Box', hsn: '48191', qty: 1, unit: 'NOS', rate: 100, gst: 5 }],
    }))
    expect(bad.inJson).toBe(false)
    expect(bad.reason).toContain('48191')
  })
})
