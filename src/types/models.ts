// ── Sync-ready base: every record carries these so a cloud sync layer can
//    plug in later without changing modules. ────────────────────────────────
export interface BaseRecord {
  id: string            // uuid
  firm_id: string       // owning company (multi-firm)
  created_at: string    // ISO
  updated_at: string    // ISO
  is_deleted: boolean   // soft delete
  _dirty?: boolean      // pending push to cloud (used by future sync queue)
}

export type PartyRole = 'customer' | 'vendor'

// Unified Party — replaces separate Customer / Vendor / Beneficiary.
export interface Party extends BaseRecord {
  name: string
  roles: PartyRole[]          // ['customer'], ['vendor'], or both
  gst: string
  phone: string
  email: string
  addr: string
  city: string
  pin: string
  state: string               // GST state code, e.g. "05"
  is_consumer: boolean        // B2C (no GST)
  /** firm gets M/S. individual is a person — no M/S. */
  party_kind?: 'firm' | 'individual'
  // Bank details (for RTGS/NEFT payments) — lives on the party itself
  bank: string
  acno: string
  ifsc: string
  acname: string
  /** Credit period in days — filled into invoice Terms & Conditions payment clause. */
  payment_days?: number | null
  /** What the customer already owed before bills kept in this app. Added once. */
  opening_receivable?: number | null
  /** What we already owed this vendor before purchases kept in this app. */
  opening_payable?: number | null
  /** Opening date. Empty is treated as 1 Apr 2000, before normal bills. */
  opening_date?: string | null
}

export type ItemUnit = 'PCS' | 'KG' | 'MTR' | 'NOS' | 'BOX' | 'SET' | string

export type PurchaseLineKind = 'inventory' | 'reel' | 'consumable' | 'capital' | 'expense'
export type ExpenseCategory = 'building_material' | 'utilities' | 'repairs' | 'freight' | 'professional' | 'other'
export type CapitalAssetSource = 'purchase' | 'inventory'

export interface Item extends BaseRecord {
  name: string
  unit: ItemUnit
  hsn: string
  gst: number                 // %
  rate: number                // default selling rate
  // box attributes (optional)
  size: string
  gsm: string
  bf: string
  // inventory (optional)
  track_stock?: boolean       // include in stock tracking
  opening_stock?: number      // qty on hand before first recorded txn
  reorder_level?: number      // low-stock threshold
  purchase_rate?: number      // last/standard buy rate (for stock value)
}

/** Per-firm sales invoice numbering style (prefix is separate on Firm). */
export type BillNoFormat =
  | 'dash_4'       // INV-0001
  | 'slash_4'      // INV/0001
  | 'compact_4'    // INV0001
  | 'dash_5'       // INV-00001
  | 'dash_3'       // INV-001
  | 'dash_plain'   // INV-1
  | 'fy_slash_4'   // INV/24-25/0001

export interface Firm {
  id: string
  name: string
  gst: string
  addr: string
  city: string
  state: string
  pin: string
  phone: string
  email: string
  bank_name: string
  bank_acno: string
  bank_ifsc: string
  logo?: string
  signature?: string
  prefix?: string
  next_bill_no?: number
  /** Credit note series prefix — default CN. */
  cn_prefix?: string
  next_cn_no?: number
  /** Debit note series prefix — default DN. */
  dn_prefix?: string
  next_dn_no?: number
  /** Sales invoice number layout — per firm. Default INV-0001 style. */
  bill_no_format?: BillNoFormat
  /** YYYY-MM months whose sales invoices are locked (after GSTR-1 filing). */
  locked_sales_months?: string[]
  decl?: string
  terms?: string
  created_at: string
  updated_at: string
  is_deleted: boolean
  _dirty?: boolean
}

export interface InvoiceItemLine {
  item_id: string | null
  name: string
  hsn: string
  size?: string
  gsm?: string
  bf?: string
  extra?: string
  qty: number
  unit: ItemUnit
  rate: number
  gst: number                 // %
}

export type GstType = 'intra' | 'inter' | 'IGST' | 'CGST_SGST'
export type PayStatus = 'PAID' | 'PARTIAL' | 'UNPAID'

export interface ShipDetails {
  name: string
  addr: string
  city: string
  pin: string
  email: string
  gstin: string
  state: string
}

export interface Invoice extends BaseRecord {
  doc_type: 'INVOICE' | 'BILL_OF_SUPPLY' | 'CREDIT_NOTE' | 'DEBIT_NOTE' | 'DELIVERY_CHALLAN' | 'invoice'
  bill_no: string
  date: string
  ref?: string
  /** Original tax invoice this credit/debit note is against. */
  against_invoice_id?: string | null
  against_bill_no?: string
  against_bill_date?: string
  party_id: string | null
  party_name: string
  party_snapshot: Partial<Party>   // frozen at bill time
  sameAsBuyer?: boolean
  ship?: ShipDetails | null
  dispatch?: string
  lr?: string
  vehicle?: string
  transMode?: string
  transporterName?: string
  transporterId?: string
  eway?: string
  dest?: string
  distance?: number
  docNo?: string
  payment?: string
  gst_type: GstType
  taxBuckets?: Record<number, { taxable: number; tax: number }>
  items: InvoiceItemLine[]
  /** Gross subtotal before bill discount. */
  sub: number
  /** Trade discount in ₹ (before tax). */
  discount_amount?: number
  /** When discount was entered as %. */
  discount_pct?: number
  total_tax: number
  round_off: number
  grand_total: number
  amt_paid: number
  pay_status: PayStatus
  /** Dispute. FIFO skips this bill. Status stays HOLD until cleared. */
  payment_hold?: boolean
  /** Last recorded receipt / payment date (ledger Payment/Receipt row). */
  last_payment_date?: string
  /** Sale voucher did not post. Edit and save again to retry. */
  ledger_pending?: boolean
  notes: string
  /** When true, invoice lines reduce tracked inventory qty. Default off for new bills. */
  update_stock?: boolean
  /** Set when bill is Cancelled (visible in history; GSTR Table 13 cancelled). */
  cancelled_at?: string | null
  editReason?: string
  deletedAt?: string
  deleteReason?: string
}

export interface Recipe extends BaseRecord {
  name: string
  customer_name: string
  box_name: string
  print_type: 'printed' | 'non-printed'
  dimension_unit: 'mm' | 'inch'
  ply: string
  flute: string
  form: any          // Dynamic inputs object
  results: any       // Dynamic outputs object
}

export interface PurchaseItemLine {
  item_id: string | null
  name: string
  hsn: string
  qty: number
  unit: string
  rate: number
  gst: number                 // %
  line_kind?: PurchaseLineKind
  is_kraft_reel?: boolean
  paper_type?: PaperType
  reel_no?: string
  deckle_size?: string
  gsm?: string
  bf?: string
  color?: 'NS' | 'GY' | 'NATURAL_BROWN' | string
  reel_weight?: number
  reel_count?: number
  is_consumable?: boolean
  consumable_type?: 'glue' | 'ink' | 'stitching_wire' | 'strapping_roll'
  /** Ink shade when consumable_type is ink. */
  ink_color?: string
  is_capital?: boolean
  capital_category?: CapitalCategory
  asset_tag?: string
  is_expense?: boolean
  expense_category?: ExpenseCategory
}

export interface Purchase extends BaseRecord {
  supplier_name: string
  supplier_id: string | null
  bill_no: string
  date: string
  received_date?: string
  payment?: string
  gst_type: GstType
  items: PurchaseItemLine[]
  sub: number
  total_tax: number
  round_off: number
  grand_total: number
  amt_paid: number
  pay_status: PayStatus
  /** Last recorded payment date (ledger Payment row). */
  last_payment_date?: string
  notes: string
  /** When true, purchase lines update inventory / reel / consumable stock. Default off for new bills. */
  update_stock?: boolean
}

export interface LedgerEntry {
  accountId: string
  accountName: string
  debit: number
  credit: number
}

export interface Voucher extends BaseRecord {
  voucher_no: string
  date: string
  type: 'SALE' | 'PURCHASE' | 'PAYMENT' | 'RECEIPT' | 'JOURNAL' | 'CONTRA'
  narration: string
  entries: LedgerEntry[]
  ref_id?: string
  ref_type?: string
}

export interface Account extends BaseRecord {
  code: string
  name: string
  group: string
  normal: 'Dr' | 'Cr'
  open_bal_dr: number
  open_bal_cr: number
  is_system: boolean
}

export interface ActivityLog extends BaseRecord {
  action: string
  entity_type: string
  entity_id: string
  summary: string
  meta?: Record<string, unknown>
}

export interface DashboardTodo extends BaseRecord {
  text: string
  completed: boolean
}

/** Payroll — staff master, attendance, salary (Phase 1). */
export type StaffPayType = 'monthly' | 'daily_wage'
export type AttendanceMark = 'P' | 'A' | 'H' | 'L'

/** Per-day hours: duty up to the staff day (8 or 12), off-duty below that, overtime after. */
export type DayAttendanceKind = 'work' | 'holiday' | 'sunday' | 'leave' | 'absent'

export interface DayAttendance {
  /** Hours on duty; null = day not marked. Normal duty can be up to the staff working day (8 or 12). */
  duty_hours: number | null
  /** Off-duty hours (working day − duty) — paid or unpaid. */
  off_paid: boolean
  /** Overtime hours beyond the staff working day. */
  ot_hours: number
  kind?: DayAttendanceKind
}
export type PayrollRunStatus = 'draft' | 'finalized' | 'partial' | 'paid'
export type PayrollPaymentMode = 'cash' | 'transfer'
export type StaffLinePayStatus = 'pending' | 'partial' | 'paid'

export interface StaffLinePayment {
  date: string
  amount: number
  mode: PayrollPaymentMode
}

export interface StaffSalaryEntry {
  /** First payroll month this amount applies (YYYY-MM). */
  effective_period: string
  monthly_amount: number
  note?: string
}

export interface Staff extends BaseRecord {
  name: string
  phone: string
  designation: string
  /** Human employee ID from joining date, e.g. EMP-20260915-01. */
  employee_code?: string
  pay_type: StaffPayType
  /** Monthly salary (monthly staff) or monthly equivalent for daily wage (÷ calendar days). */
  monthly_amount: number
  /** Salary revisions — payroll uses the latest entry where effective_period ≤ run month. */
  salary_history?: StaffSalaryEntry[]
  daily_wage: number
  hourly_wage: number
  /** Normal working day length. 12 means duty up to 12h is regular, not OT. Default 8. */
  duty_hours_per_day?: 8 | 12
  bank: string
  acno: string
  ifsc: string
  acname: string
  is_active: boolean
  /** First working day (YYYY-MM-DD). Staff appears from joining month; days before join are not markable. */
  joining_date?: string
  /** Last working day (YYYY-MM-DD). Staff stays in that month's payroll, hidden from later months. */
  leaving_date?: string
}

export interface StaffAdvance extends BaseRecord {
  staff_id: string
  staff_name: string
  date: string
  amount: number
  mode: PayrollPaymentMode
  narration: string
  /** Payroll month this advance is adjusted in (YYYY-MM). Day 1–8 → previous month; else same month. */
  payroll_period?: string
  /** Set when deducted from a salary run (YYYY-MM). */
  applied_period?: string
  voucher_id?: string
}

/** Customer advance (in) = money received before invoice; vendor advance (out) = money paid before purchase. */
export type PartyAdvanceDirection = 'in' | 'out'
export type PartyAdvanceStatus = 'open' | 'partial' | 'applied' | 'reversed'
export type PartyAdvanceMode = 'cash' | 'bank'

export interface PartyAdvanceApplication {
  bill_id: string
  bill_kind: 'invoice' | 'purchase'
  bill_no: string
  amount: number
  date: string
}

export interface PartyAdvance extends BaseRecord {
  party_id: string | null
  party_name: string
  direction: PartyAdvanceDirection
  date: string
  amount: number
  remaining: number
  mode: PartyAdvanceMode
  narration: string
  status: PartyAdvanceStatus
  applications: PartyAdvanceApplication[]
  voucher_id?: string
}

export interface PayrollAdvanceItem {
  advance_id: string
  date: string
  amount: number
  narration: string
}

export interface PayrollLine {
  staff_id: string
  staff_name: string
  pay_type: StaffPayType
  monthly_amount: number
  daily_wage: number
  hourly_wage: number
  /** Snapshot of staff working-day length used for this line (8 or 12). */
  duty_hours_per_day?: 8 | 12
  /** Day key "01".."31" → hour breakdown */
  day_hours: Record<string, DayAttendance>
  /** @deprecated legacy marks — migrated to day_hours on load */
  attendance?: Record<string, AttendanceMark | ''>
  days_present: number
  days_half: number
  days_absent: number
  days_leave: number
  total_duty_hours: number
  total_off_unpaid_hours: number
  total_ot_hours: number
  total_paid_hours: number
  /**
   * Full-month expected duty hours after removing Sundays + holidays (× staff day).
   * Ignores joining/leaving — same calendar target for the month.
   */
  expected_duty_hours?: number
  /** Actual hours fed this month (duty + OT). */
  actual_duty_hours?: number
  /** Informational: every employed working day has a full duty day (8h or 12h). */
  duty_complete?: boolean
  /**
   * User choice: grant Sunday / holiday rest pay for this staff.
   * Default true when undefined. Worked Sunday (duty/OT) always pays.
   */
  grant_paid_offs?: boolean
  earned: number
  advance_deduction: number
  /** Advances in this salary cycle, date-wise (for payslip breakdown). */
  advance_items: PayrollAdvanceItem[]
  other_deduction: number
  net_pay: number
  /** Salary actually paid to staff (sum of payments). */
  paid_amount: number
  pay_status: StaffLinePayStatus
  payments: StaffLinePayment[]
  payment_date?: string
  payment_mode?: PayrollPaymentMode
}

export interface PayrollRun extends BaseRecord {
  period: string
  year: number
  month: number
  lines: PayrollLine[]
  total_earned: number
  total_advance: number
  total_other: number
  total_net: number
  status: PayrollRunStatus
  /** Include advances with date on or after this (YYYY-MM-DD). */
  advance_from?: string
  /** Include advances with date on or before this (YYYY-MM-DD). */
  advance_to?: string
  payment_mode: PayrollPaymentMode
  payment_date: string
  voucher_id?: string
  paid_at?: string
}

export type DocumentEntityType = 'purchase' | 'invoice' | 'voucher'
export type DocumentUploadStatus = 'pending' | 'uploaded' | 'failed'

export interface DocumentAttachment extends BaseRecord {
  firm_id: string
  entity_type: DocumentEntityType
  entity_id: string
  party_name: string
  doc_no: string
  doc_date: string
  storage_path: string
  stored_name: string
  virtual_path: string
  mime_type: string
  size_bytes: number
  original_name: string
  upload_status: DocumentUploadStatus
  upload_error?: string
  has_local_blob?: boolean
}

export type ReelColor = 'NS' | 'GY' | 'NATURAL_BROWN' | string
export type ReelStatus = 'active' | 'consumed'
export type PaperType = 'KRAFT' | 'DUPLEX'

export type CapitalCategory = 'plant_machinery' | 'furniture' | 'vehicle' | 'computer' | 'other'
export type CapitalAssetStatus = 'active' | 'disposed' | 'written_off'

export interface CapitalAsset extends BaseRecord {
  name: string
  item_id: string | null
  category: CapitalCategory
  asset_tag?: string
  supplier_id: string | null
  supplier_name: string
  purchase_id?: string
  purchase_bill_no?: string
  purchase_line_index?: number
  purchase_date: string
  source?: CapitalAssetSource
  qty: number
  unit: string
  rate: number
  amount: number
  hsn?: string
  status: CapitalAssetStatus
  notes?: string
}

export type StockStatementSegment = 'paper' | 'gum' | 'stitching_wire' | 'consumables'

export interface StockStatementPaperLine {
  id: string
  segment: 'paper'
  paper_name: string
  bf: string
  gsm: string
  qty: number
  unit: string
  rate: number
  amount: number
}

export interface StockStatementSimpleLine {
  id: string
  segment: 'gum' | 'stitching_wire' | 'consumables'
  item_name: string
  qty: number
  unit: string
  rate: number
  amount: number
}

export type StockStatementLine = StockStatementPaperLine | StockStatementSimpleLine

export interface StockStatement extends BaseRecord {
  statement_no: string
  statement_date: string
  bank_name: string
  branch_name?: string
  remarks?: string
  lines: StockStatementLine[]
}

export interface ReelStock extends BaseRecord {
  reel_no: string
  paper_type?: PaperType
  supplier_id: string | null
  supplier_name: string
  purchase_id?: string
  purchase_bill_no?: string
  deckle_size: string
  /** Deckle width in millimetres (preferred for calc). */
  deckle_mm?: number
  /** Deckle width in inches. */
  deckle_inch?: number
  gsm: string
  bf: string
  color: ReelColor
  opening_weight: number
  current_weight: number
  rate: number
  status: ReelStatus
  /** How the reel entered stock (manual batch). */
  intake_condition?: 'fresh' | 'partial'
  /** Free remark — e.g. party / box item this reel is for. */
  remark?: string
}

export type ConsumableLotStatus = 'active' | 'consumed'

/** Pack/bag-based consumable stock (gum, ink, wire, strapping) — no bag numbering. */
export interface ConsumableLot extends BaseRecord {
  stock_type: 'glue' | 'ink' | 'stitching_wire' | 'strapping_roll'
  date: string
  supplier_id?: string | null
  supplier_name?: string
  purchase_id?: string
  purchase_bill_no?: string
  /** Required when stock_type is ink (e.g. Black, Cyan, Red). */
  ink_color?: string
  /** KG per bag / roll. */
  pack_size_kg: number
  packs_total: number
  packs_remaining: number
  weight_total: number
  weight_remaining: number
  rate: number
  status: ConsumableLotStatus
  remark?: string
}

export type ProductionJobStatus = 'open' | 'in_progress' | 'ready' | 'dispatched' | 'closed'
export interface ProductionJob extends BaseRecord {
  date: string
  customer_id: string | null
  customer_name: string
  job_no: string
  item_id: string | null
  box_name: string
  box_size: string
  target_qty: number
  status: ProductionJobStatus
  notes: string
}

export type ProductionStage =
  | 'corrugation'
  | 'paper_cutting'
  | 'pasting'
  | 'thin_blade'
  | 'printer_slotter'
  | 'stitching'
  | 'dispatch'

export type ProductionStockType =
  | 'raw_reel'
  | '2ply'
  | 'cut_sheet'
  | 'pasted_sheet'
  | 'trimmed_sheet'
  | 'printed_sheet'
  | 'finished_box'
  | 'glue'
  | 'ink'
  | 'stitching_wire'
  | 'strapping_roll'
  | 'waste'

export interface ProductionStageEntry extends BaseRecord {
  job_id: string
  date: string
  stage: ProductionStage
  input_stock_type: ProductionStockType
  input_ref_id?: string
  input_qty: number
  input_weight: number
  output_stock_type: ProductionStockType
  output_qty: number
  output_weight: number
  waste_qty: number
  waste_weight: number
  notes: string
}

export interface StockMovement extends BaseRecord {
  date: string
  source: 'purchase' | 'production' | 'dispatch' | 'adjustment' | 'consumption'
  ref_id: string
  stock_type: ProductionStockType
  stock_ref_id?: string
  job_id?: string
  customer_id?: string | null
  qty_in: number
  qty_out: number
  weight_in: number
  weight_out: number
  waste_qty: number
  waste_weight: number
  notes?: string
}

export type ItemStockMovementSource = 'manual' | 'purchase' | 'invoice' | 'production' | 'import'

export interface ItemStockMovement extends BaseRecord {
  item_id: string
  date: string
  source: ItemStockMovementSource
  ref_type: 'manual_adjustment' | 'purchase' | 'invoice' | 'production' | 'opening' | string
  ref_id?: string
  qty_delta: number
  unit: ItemUnit
  rate?: number
  reason_code: string
  notes?: string
}

