import { db } from '@/data/db'
import { nowISO } from '@/data/util'
import { getSupabase } from '@/services/supabase'
import { cloudRoleAllowsPayroll } from '@/services/access'
import { reloadAllStores } from '@/services/reloadStores'
import { useAuthStore } from '@/stores/auth'
import { resolveNextSequence } from '@/services/invoiceNumber'
import type {
  Firm, Party, Item, Invoice, Purchase, Recipe, Account, Voucher, ItemStockMovement, DashboardTodo,
  DocumentAttachment,
} from '@/types/models'
import {
  pushPendingDocumentUploads,
  cacheRecentRemoteDocuments,
} from '@/services/documentAttachments'
import {
  pullSignaturesFromCloud,
  pushSignaturesToCloud,
} from '@/services/firmSignatureCloud'
import {
  pullPayrollFromCloud,
  pushPayrollToCloud,
} from '@/services/payrollCloud'
import { dedupeAllPayrollRuns } from '@/services/payrollRuns'
import { onLocalDirty } from '@/services/localDirty'
import { normalizePaymentDays } from '@/services/invoiceTerms'
import type { RealtimeChannel } from '@supabase/supabase-js'

type SyncTable =
  | 'firms'
  | 'parties'
  | 'items'
  | 'invoices'
  | 'purchases'
  | 'recipes'
  | 'accounts'
  | 'vouchers'
  | 'reel_stocks'
  | 'consumable_lots'
  | 'production_jobs'
  | 'production_stages'
  | 'stock_movements'
  | 'item_stock_movements'
  | 'dashboard_todos'
  | 'document_attachments'
  | 'staff'
  | 'staff_advances'
  | 'payroll_runs'
  | 'party_advances'

const TABLE_MAP: Record<SyncTable, string> = {
  firms: 'firms',
  parties: 'parties',
  items: 'items',
  invoices: 'invoices',
  purchases: 'purchases',
  recipes: 'recipes',
  accounts: 'accounts',
  vouchers: 'vouchers',
  reel_stocks: 'reel_stocks',
  consumable_lots: 'consumable_lots',
  production_jobs: 'production_jobs',
  production_stages: 'production_stages',
  stock_movements: 'stock_movements',
  item_stock_movements: 'item_stock_movements',
  dashboard_todos: 'dashboard_todos',
  document_attachments: 'document_attachments',
  staff: 'staff',
  staff_advances: 'staff_advances',
  payroll_runs: 'payroll_runs',
  party_advances: 'party_advances',
}

const PAYROLL_SYNC_TABLES: SyncTable[] = ['staff', 'staff_advances', 'payroll_runs']

function syncTables(tables: SyncTable[]): SyncTable[] {
  if (cloudRoleAllowsPayroll()) return tables
  return tables.filter((name) => !PAYROLL_SYNC_TABLES.includes(name))
}

const PAYLOAD_TABLES: SyncTable[] = [
  'invoices',
  'purchases',
  'recipes',
  'accounts',
  'vouchers',
  'reel_stocks',
  'consumable_lots',
  'production_jobs',
  'production_stages',
  'stock_movements',
  'item_stock_movements',
  'dashboard_todos',
  'document_attachments',
  'staff',
  'staff_advances',
  'payroll_runs',
  'party_advances',
]

function isNewer(remote: string, local?: string): boolean {
  if (!local) return true
  return new Date(remote).getTime() > new Date(local).getTime()
}

/**
 * Local row is unsynced and cloud is newer — keep both.
 * Do not copy cloud over local, and do not push local over cloud.
 */
export function shouldKeepBothCopies(
  local: { updated_at?: string; _dirty?: boolean } | null | undefined,
  remoteUpdatedAt?: string | null,
): boolean {
  if (!local?._dirty) return false
  if (!remoteUpdatedAt) return false
  return isNewer(remoteUpdatedAt, local.updated_at)
}

export function partyKindFromCloud(value: unknown): 'firm' | 'individual' | undefined {
  return value === 'firm' || value === 'individual' ? value : undefined
}

/** Cloud kind wins when present. Missing column/value keeps the local kind. */
export function partyKindAfterPull(
  cloud: unknown,
  local?: 'firm' | 'individual' | null,
): 'firm' | 'individual' | undefined {
  return partyKindFromCloud(cloud) ?? partyKindFromCloud(local)
}

const PULL_PAGE_SIZE = 1000
const EPOCH_ISO = '1970-01-01T00:00:00.000Z'
const LAST_SYNC_AT_KEY = 'pama_last_sync_at'
const LAST_SYNC_RESULT_KEY = 'pama_last_sync_result'
const LAST_SYNC_ERROR_KEY = 'pama_last_sync_error'
const LAST_SYNC_WARNING_KEY = 'pama_last_sync_warning'
const OPTIONAL_TABLE_MIGRATIONS: Partial<Record<SyncTable, string>> = {
  reel_stocks: '005_production_tracking.sql',
  consumable_lots: '017_consumable_lots.sql',
  production_jobs: '005_production_tracking.sql',
  production_stages: '005_production_tracking.sql',
  stock_movements: '005_production_tracking.sql',
  item_stock_movements: '006_item_stock_movements.sql',
  dashboard_todos: '008_dashboard_todos.sql',
  document_attachments: '009_document_attachments.sql',
  staff: '011_payroll.sql',
  staff_advances: '011_payroll.sql',
  payroll_runs: '011_payroll.sql',
  party_advances: '018_party_advances.sql',
}

/** Optional-table / migration warnings — not hard sync failures. */
export function isOptionalMigrationWarning(value: string): boolean {
  if (!value) return false
  if (/Supabase table ".+" missing\. Run supabase\/migrations\//i.test(value)) return true
  return Object.values(OPTIONAL_TABLE_MIGRATIONS).some((file) => value.includes(file))
}

let syncInFlight: Promise<string> | null = null

export interface SyncDiagnostics {
  lastPull: string
  lastSyncAt: string
  lastSyncResult: string
  lastSyncError: string
  /** Non-fatal issues (e.g. optional Supabase table not migrated yet). */
  lastSyncWarning: string
}

function isMissingRemoteTableError(message: string): boolean {
  return /Could not find the table .* in the schema cache|relation .* does not exist/i.test(message)
}

function optionalTableWarning(localName: SyncTable, message: string): string {
  const migration = OPTIONAL_TABLE_MIGRATIONS[localName]
  if (!migration || !isMissingRemoteTableError(message)) return ''
  return `Supabase table "${TABLE_MAP[localName]}" missing. Run supabase/migrations/${migration} in Supabase SQL Editor. Local pending rows stay dirty and will sync after migration.`
}

function uniqWarnings(warnings: string[]): string[] {
  return [...new Set(warnings.filter(Boolean))]
}

function withWarnings(message: string, warnings?: string[]): string {
  const unique = uniqWarnings(warnings || [])
  return unique.length ? `${message}. ${unique.join(' ')}` : message
}

function dirtyPullWarning(localName: SyncTable): string {
  return `Skipped "${TABLE_MAP[localName]}" — both local and cloud changed. Both copies were kept: local was not overwritten, and cloud was not overwritten.`
}

function runSingleFlightSync(work: () => Promise<string>): Promise<string> {
  if (syncInFlight) return syncInFlight
  syncInFlight = work().finally(() => {
    syncInFlight = null
  })
  return syncInFlight
}

function readLocalStorage(key: string): string {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function rememberSyncResult(message: string, error = '', warning = ''): void {
  try {
    localStorage.setItem(LAST_SYNC_AT_KEY, nowISO())
    localStorage.setItem(LAST_SYNC_RESULT_KEY, message)
    // Older builds stuffed optional migration notes into lastSyncError — split them.
    const errIsWarn = error && isOptionalMigrationWarning(error)
    const hardError = errIsWarn ? '' : error
    const warnText = uniqWarnings([warning, errIsWarn ? error : '']).join(' ')
    if (hardError) localStorage.setItem(LAST_SYNC_ERROR_KEY, hardError)
    else localStorage.removeItem(LAST_SYNC_ERROR_KEY)
    if (warnText) localStorage.setItem(LAST_SYNC_WARNING_KEY, warnText)
    else localStorage.removeItem(LAST_SYNC_WARNING_KEY)
  } catch {
    // Diagnostics should never block sync.
  }
}

export function getSyncDiagnostics(): SyncDiagnostics {
  const rawError = readLocalStorage(LAST_SYNC_ERROR_KEY)
  const rawWarning = readLocalStorage(LAST_SYNC_WARNING_KEY)
  // Migrate legacy: optional-table text stored as error → show as warning.
  if (rawError && isOptionalMigrationWarning(rawError) && !rawWarning) {
    return {
      lastPull: readLocalStorage('pama_last_pull'),
      lastSyncAt: readLocalStorage(LAST_SYNC_AT_KEY),
      lastSyncResult: readLocalStorage(LAST_SYNC_RESULT_KEY),
      lastSyncError: '',
      lastSyncWarning: rawError,
    }
  }
  return {
    lastPull: readLocalStorage('pama_last_pull'),
    lastSyncAt: readLocalStorage(LAST_SYNC_AT_KEY),
    lastSyncResult: readLocalStorage(LAST_SYNC_RESULT_KEY),
    lastSyncError: rawError,
    lastSyncWarning: rawWarning,
  }
}

/** Supabase returns max 1000 rows per request — paginate until all rows are fetched. */
async function fetchAllOrgRows(
  sb: NonNullable<ReturnType<typeof getSupabase>>,
  table: string,
  orgId: string,
  sinceIso: string,
  select: string,
): Promise<any[]> {
  const all: any[] = []
  let from = 0
  while (true) {
    const { data, error } = await sb
      .from(table)
      .select(select)
      .eq('org_id', orgId)
      .gte('updated_at', sinceIso)
      .order('updated_at', { ascending: true })
      .range(from, from + PULL_PAGE_SIZE - 1)
    if (error) throw error
    if (!data?.length) break
    all.push(...data)
    if (data.length < PULL_PAGE_SIZE) break
    from += PULL_PAGE_SIZE
  }
  return all
}

async function upsertCloudRow(
  sb: NonNullable<ReturnType<typeof getSupabase>>,
  orgId: string,
  localName: SyncTable,
  remoteName: string,
  rec: any,
  cloudUpdatedAt: string,
  opts?: { skipIfRemoteNewer?: boolean },
): Promise<{ error?: string; skipped?: string; held?: boolean }> {
  if (opts?.skipIfRemoteNewer) {
    const { data: remoteRow, error: readErr } = await sb
      .from(remoteName)
      .select('updated_at')
      .eq('id', rec.id)
      .eq('org_id', orgId)
      .maybeSingle()
    if (readErr) {
      if (!isMissingRemoteTableError(readErr.message || '')) {
        return { error: readErr.message || 'Cloud read failed' }
      }
    } else if (shouldKeepBothCopies(rec, remoteRow?.updated_at)) {
      return { held: true }
    }
  }

  const row: any = {
    id: rec.id,
    org_id: orgId,
    is_deleted: rec.is_deleted,
    created_at: rec.created_at,
    updated_at: cloudUpdatedAt,
  }

  if (localName === 'firms') {
    const { data: remoteFirm } = await sb
      .from(remoteName)
      .select('next_bill_no, next_cn_no, next_dn_no')
      .eq('id', rec.id)
      .eq('org_id', orgId)
      .maybeSingle()
    Object.assign(row, {
      name: rec.name, gst: rec.gst, addr: rec.addr, city: rec.city, state: rec.state,
      pin: rec.pin, phone: rec.phone, email: rec.email,
      bank_name: rec.bank_name, bank_acno: rec.bank_acno, bank_ifsc: rec.bank_ifsc,
      logo: rec.logo, signature: rec.signature, decl: rec.decl, terms: rec.terms,
      prefix: rec.prefix || 'INV',
      next_bill_no: Math.max(Number(rec.next_bill_no) || 1, Number(remoteFirm?.next_bill_no) || 1),
      cn_prefix: rec.cn_prefix || 'CN',
      next_cn_no: Math.max(Number(rec.next_cn_no) || 1, Number(remoteFirm?.next_cn_no) || 1),
      dn_prefix: rec.dn_prefix || 'DN',
      next_dn_no: Math.max(Number(rec.next_dn_no) || 1, Number(remoteFirm?.next_dn_no) || 1),
      bill_no_format: rec.bill_no_format || 'dash_4',
      locked_sales_months: Array.isArray(rec.locked_sales_months) ? rec.locked_sales_months : [],
    })
  } else if (localName === 'parties') {
    Object.assign(row, {
      firm_id: rec.firm_id, name: rec.name, roles: rec.roles, gst: rec.gst,
      phone: rec.phone, email: rec.email, addr: rec.addr, city: rec.city,
      pin: rec.pin, state: rec.state, is_consumer: rec.is_consumer,
      bank: rec.bank, acno: rec.acno, ifsc: rec.ifsc, acname: rec.acname,
      payment_days: normalizePaymentDays(rec.payment_days),
      opening_receivable: Number(rec.opening_receivable) || 0,
      opening_payable: Number(rec.opening_payable) || 0,
      opening_date: rec.opening_date || null,
    })
    const kind = partyKindFromCloud(rec.party_kind)
    if (kind) row.party_kind = kind
  } else if (localName === 'items') {
    Object.assign(row, {
      firm_id: rec.firm_id, name: rec.name, unit: rec.unit, hsn: rec.hsn,
      gst: rec.gst, rate: rec.rate, size: rec.size, gsm: rec.gsm, bf: rec.bf,
      track_stock: rec.track_stock, opening_stock: rec.opening_stock,
      reorder_level: rec.reorder_level, purchase_rate: rec.purchase_rate,
    })
  } else {
    row.firm_id = rec.firm_id
    row.payload = { ...rec, updated_at: cloudUpdatedAt }
  }

  let { error } = await sb.from(remoteName).upsert(row)
  if (error && /column .* does not exist|Could not find .* column/i.test(error.message || '')) {
    // Older Supabase schemas keep syncing core data until the latest migration is applied.
    for (const k of [
      'signature', 'track_stock', 'opening_stock', 'reorder_level', 'purchase_rate',
      'locked_sales_months', 'payment_days', 'party_kind',
      'opening_receivable', 'opening_payable', 'opening_date',
      'cn_prefix', 'next_cn_no', 'dn_prefix', 'next_dn_no',
    ]) {
      delete row[k]
    }
    ;({ error } = await sb.from(remoteName).upsert(row))
  }
  if (error) {
    const skipped = optionalTableWarning(localName, error.message || '')
    if (skipped) return { skipped }
    return { error: error.message || 'Cloud upsert failed' }
  }
  return {}
}

async function repairLocalInvoiceNumberState(): Promise<number> {
  // Printed bill numbers stay as printed. Only raise the next-number counter
  // when it is behind existing invoices, so the next new bill does not collide.
  let raised = 0
  const firms = await db.firms.filter((f) => !f.is_deleted).toArray()
  for (const firm of firms) {
    const invoices = await db.invoices.where('firm_id').equals(firm.id).toArray()
    const resolved = resolveNextSequence(firm, invoices)
    if ((firm.next_bill_no || 1) < resolved) {
      await db.firms.put({ ...firm, next_bill_no: resolved, updated_at: nowISO(), _dirty: true })
      raised++
    }
  }
  return raised
}

/** Push dirty payroll rows immediately after attendance save (multi-device sync). */
export async function pushPayrollDirtyToCloud(): Promise<{ ok: boolean; pushed: number; held?: boolean; error?: string }> {
  const auth = useAuthStore()
  const sb = getSupabase()
  if (!sb || !auth.canSync || !auth.orgId) {
    return { ok: false, pushed: 0, error: 'Login + Supabase required for cloud sync' }
  }

  let pushed = 0
  let held = false
  const orgId = auth.orgId
  const cloudUpdatedAt = nowISO()

  for (const localName of syncTables(PAYROLL_SYNC_TABLES)) {
    const remoteName = TABLE_MAP[localName]
    const table = (db as any)[localName]
    if (!table) continue
    const dirty = await table.filter((r: any) => r._dirty === true).toArray()

    for (const rec of dirty) {
      const result = await upsertCloudRow(sb, orgId, localName, remoteName, rec, cloudUpdatedAt, {
        skipIfRemoteNewer: true,
      })
      if (result.error) return { ok: false, pushed, held, error: result.error }
      if (result.held) {
        held = true
        continue
      }
      await table.update(rec.id, { _dirty: false, updated_at: cloudUpdatedAt })
      pushed++
    }
  }

  return { ok: true, pushed, held }
}

/** After local payroll save, push table rows + org_settings snapshot when cloud is ready. */
export async function syncPayrollToCloudIfReady(): Promise<void> {
  const auth = useAuthStore()
  if (!auth.canSync) return
  try {
    const rowPush = await pushPayrollDirtyToCloud()
    // A newer cloud payroll row stays on the server. Do not replace the snapshot either.
    if (rowPush.held) return
    await pushPayrollToCloud()
  } catch {
    /* non-blocking */
  }
}

/** Push all _dirty records to Supabase (jsonb payload tables). */
export async function pushDirtyToCloud(): Promise<{ ok: boolean; pushed: number; error?: string; warnings?: string[] }> {
  const auth = useAuthStore()
  const sb = getSupabase()
  if (!sb || !auth.canSync || !auth.orgId) {
    return { ok: false, pushed: 0, error: 'Login + Supabase required for cloud sync' }
  }

  let pushed = 0
  const warnings: string[] = []
  const orgId = auth.orgId
  const cloudUpdatedAt = nowISO()

  for (const [localName, remoteName] of Object.entries(TABLE_MAP) as [SyncTable, string][]) {
    if (!cloudRoleAllowsPayroll() && PAYROLL_SYNC_TABLES.includes(localName)) continue
    const table = (db as any)[localName]
    if (!table) continue
    const dirty = await table.filter((r: any) => r._dirty === true).toArray()

    for (const rec of dirty) {
      const result = await upsertCloudRow(sb, orgId, localName, remoteName, rec, cloudUpdatedAt, {
        skipIfRemoteNewer: true,
      })
      if (result.error) return { ok: false, pushed, error: result.error, warnings: uniqWarnings(warnings) }
      if (result.held) {
        warnings.push(dirtyPullWarning(localName))
        continue
      }
      if (result.skipped) {
        warnings.push(result.skipped)
        break
      }

      await table.update(rec.id, { _dirty: false, updated_at: cloudUpdatedAt })
      pushed++
    }
  }

  return { ok: true, pushed, warnings: uniqWarnings(warnings) }
}

/** Push every local record to cloud (use after import or when cloud is missing data). */
export async function pushAllToCloud(): Promise<{ ok: boolean; pushed: number; error?: string; warnings?: string[] }> {
  const auth = useAuthStore()
  const sb = getSupabase()
  if (!sb || !auth.canSync || !auth.orgId) {
    return { ok: false, pushed: 0, error: 'Login + Supabase required for cloud sync' }
  }

  let pushed = 0
  const warnings: string[] = []
  const orgId = auth.orgId
  const cloudUpdatedAt = nowISO()

  for (const [localName, remoteName] of Object.entries(TABLE_MAP) as [SyncTable, string][]) {
    if (!cloudRoleAllowsPayroll() && PAYROLL_SYNC_TABLES.includes(localName)) continue
    const table = (db as any)[localName]
    if (!table) continue
    const rows = await table.toArray()

    for (const rec of rows) {
      const result = await upsertCloudRow(sb, orgId, localName, remoteName, rec, cloudUpdatedAt)
      if (result.error) return { ok: false, pushed, error: result.error, warnings: uniqWarnings(warnings) }
      if (result.skipped) {
        warnings.push(result.skipped)
        for (const row of rows) await table.update(row.id, { _dirty: true })
        break
      }
      await table.update(rec.id, { _dirty: false, updated_at: cloudUpdatedAt })
      pushed++
    }
  }

  return { ok: true, pushed, warnings: uniqWarnings(warnings) }
}

/** Pull cloud records updated after `since` and merge into Dexie when remote is newer. */
export async function pullFromCloud(since?: string): Promise<{ ok: boolean; pulled: number; _maxCloudTs?: string; error?: string; warnings?: string[] }> {
  const auth = useAuthStore()
  const sb = getSupabase()
  if (!sb || !auth.canSync || !auth.orgId) {
    return { ok: false, pulled: 0, error: 'Not logged in' }
  }

  const orgId = auth.orgId
  const sinceIso = since || localStorage.getItem('pama_last_pull') || EPOCH_ISO
  let pulled = 0
  let _maxCloudTs = ''
  const warnings: string[] = []

  const noteCloudTs = (updatedAt?: string) => {
    if (updatedAt && updatedAt > _maxCloudTs) _maxCloudTs = updatedAt
  }

  const merge = async <T extends { id: string; updated_at: string }>(
    localName: SyncTable,
    table: { get: (id: string) => Promise<T | undefined>; put: (r: T) => Promise<unknown> },
    row: T,
  ) => {
    // Track highest cloud timestamp to anchor next incremental pull.
    noteCloudTs(row.updated_at)
    const local = await table.get(row.id)
    if (!isNewer(row.updated_at, local?.updated_at)) return
    if (shouldKeepBothCopies(local, row.updated_at)) {
      warnings.push(dirtyPullWarning(localName))
      return
    }
    await table.put({ ...row, _dirty: false })
    pulled++
  }

  try {
    const firms = await fetchAllOrgRows(sb, 'firms', orgId, sinceIso, '*')
    for (const r of firms) {
      const firm: Firm = {
        id: r.id,
        name: r.name,
        gst: r.gst || '',
        addr: r.addr || '',
        city: r.city || '',
        state: r.state || '',
        pin: r.pin || '',
        phone: r.phone || '',
        email: r.email || '',
        bank_name: r.bank_name || '',
        bank_acno: r.bank_acno || '',
        bank_ifsc: r.bank_ifsc || '',
        logo: r.logo || '',
        signature: r.signature || '',
        decl: r.decl || '',
        terms: r.terms || '',
        prefix: r.prefix || 'INV',
        next_bill_no: r.next_bill_no || 1,
        cn_prefix: r.cn_prefix || 'CN',
        next_cn_no: r.next_cn_no || 1,
        dn_prefix: r.dn_prefix || 'DN',
        next_dn_no: r.next_dn_no || 1,
        bill_no_format: r.bill_no_format || 'dash_4',
        locked_sales_months: Array.isArray(r.locked_sales_months) ? r.locked_sales_months : [],
        created_at: r.created_at,
        updated_at: r.updated_at,
        is_deleted: r.is_deleted,
        _dirty: false,
      }
      noteCloudTs(firm.updated_at)
      const local = await db.firms.get(firm.id)
      if (local && isNewer(firm.updated_at, local.updated_at)) {
        if (shouldKeepBothCopies(local, firm.updated_at)) {
          warnings.push(dirtyPullWarning('firms'))
          continue
        }
        const nextBillNo = Math.max(local.next_bill_no || 1, firm.next_bill_no || 1)
        const nextCnNo = Math.max(local.next_cn_no || 1, firm.next_cn_no || 1)
        const nextDnNo = Math.max(local.next_dn_no || 1, firm.next_dn_no || 1)
        await db.firms.put({
          ...firm,
          next_bill_no: nextBillNo,
          next_cn_no: nextCnNo,
          next_dn_no: nextDnNo,
          cn_prefix: firm.cn_prefix || local.cn_prefix || 'CN',
          dn_prefix: firm.dn_prefix || local.dn_prefix || 'DN',
          locked_sales_months: Array.isArray(r.locked_sales_months)
            ? r.locked_sales_months
            : (local.locked_sales_months || []),
          _dirty:
            nextBillNo > (firm.next_bill_no || 1)
            || nextCnNo > (firm.next_cn_no || 1)
            || nextDnNo > (firm.next_dn_no || 1),
        })
        pulled++
      } else if (!local) {
        await merge('firms', db.firms, firm)
      }
    }

    const parties = await fetchAllOrgRows(sb, 'parties', orgId, sinceIso, '*')
    for (const r of parties) {
      const localParty = await db.parties.get(r.id)
      const party: Party = {
        id: r.id,
        firm_id: r.firm_id,
        name: r.name,
        roles: r.roles || [],
        gst: r.gst || '',
        phone: r.phone || '',
        email: r.email || '',
        addr: r.addr || '',
        city: r.city || '',
        pin: r.pin || '',
        state: r.state || '',
        is_consumer: r.is_consumer,
        party_kind: partyKindAfterPull(r.party_kind, localParty?.party_kind),
        bank: r.bank || '',
        acno: r.acno || '',
        ifsc: r.ifsc || '',
        acname: r.acname || '',
        payment_days: normalizePaymentDays(r.payment_days),
        opening_receivable: Number(r.opening_receivable) || 0,
        opening_payable: Number(r.opening_payable) || 0,
        opening_date: r.opening_date || null,
        created_at: r.created_at,
        updated_at: r.updated_at,
        is_deleted: r.is_deleted,
        _dirty: false,
      }
      await merge('parties', db.parties, party)
    }

    const items = await fetchAllOrgRows(sb, 'items', orgId, sinceIso, '*')
    for (const r of items) {
      const item: Item = {
        id: r.id,
        firm_id: r.firm_id,
        name: r.name,
        unit: r.unit || 'PCS',
        hsn: r.hsn || '',
        gst: Number(r.gst) || 0,
        rate: Number(r.rate) || 0,
        size: r.size || '',
        gsm: r.gsm || '',
        bf: r.bf || '',
        track_stock: r.track_stock !== false,
        opening_stock: Number(r.opening_stock) || 0,
        reorder_level: Number(r.reorder_level) || 0,
        purchase_rate: Number(r.purchase_rate) || 0,
        created_at: r.created_at,
        updated_at: r.updated_at,
        is_deleted: r.is_deleted,
        _dirty: false,
      }
      await merge('items', db.items, item)
    }

    for (const name of syncTables(PAYLOAD_TABLES)) {
      let rows: any[]
      try {
        rows = await fetchAllOrgRows(
          sb,
          TABLE_MAP[name],
          orgId,
          sinceIso,
          'id, firm_id, payload, is_deleted, created_at, updated_at',
        )
      } catch (e: any) {
        const skipped = optionalTableWarning(name, e?.message || '')
        if (skipped) {
          warnings.push(skipped)
          continue
        }
        throw e
      }
      const table = (db as any)[name] as { get: (id: string) => Promise<any>; put: (r: any) => Promise<void> }
      for (const r of rows) {
        const payload = r.payload as Invoice | Purchase | Recipe | Account | Voucher | ItemStockMovement | DashboardTodo | DocumentAttachment
        const rec = {
          ...payload,
          id: r.id,
          firm_id: r.firm_id,
          is_deleted: r.is_deleted,
          created_at: r.created_at,
          updated_at: r.updated_at,
          _dirty: false,
        }
        await merge(name, table, rec)
      }
    }
  } catch (e: any) {
    return { ok: false, pulled, _maxCloudTs, error: e?.message || 'Pull failed' }
  }

  // Use the highest cloud updated_at we saw (instead of device clock) so
  // a device whose clock is behind never misses recently-updated records.
  if (_maxCloudTs) localStorage.setItem('pama_last_pull', _maxCloudTs)
  return { ok: true, pulled, _maxCloudTs, warnings: uniqWarnings(warnings) }
}

/** Re-download all cloud data (fixes partial sync on new phone / after 1000-row limit). */
export async function runFullPullFromCloud(): Promise<string> {
  return runSingleFlightSync(async () => {
    localStorage.removeItem('pama_last_pull')
    const pull = await pullFromCloud(EPOCH_ISO)
    if (!pull.ok) {
      const message = pull.error || 'Full pull failed'
      rememberSyncResult(message, message)
      return message
    }
    const repaired = await repairLocalInvoiceNumberState()
    const payrollPull = await pullPayrollFromCloud()
    const deduped = await dedupeAllPayrollRuns()
    if (pull.pulled > 0 || payrollPull.restored > 0 || deduped > 0) await reloadAllStores()
    const warnings = uniqWarnings([
      ...(pull.warnings || []),
      ...(payrollPull.error ? [`Payroll cloud pull: ${payrollPull.error}`] : []),
    ])
    const message = withWarnings(
      pull.pulled || repaired || payrollPull.restored
        ? `Full pull: ${pull.pulled} records${repaired ? ', next bill no updated' : ''}${payrollPull.restored ? `, payroll ${payrollPull.restored}` : ''}${deduped ? `, deduped ${deduped}` : ''}`
        : 'Cloud has no data for this account',
      warnings,
    )
    rememberSyncResult(message, '', warnings.join(' '))
    return message
  })
}

/** Upload all local data to cloud (fixes phone missing data after PC import). */
export async function runFullPushToCloud(): Promise<string> {
  return runSingleFlightSync(async () => {
    const push = await pushAllToCloud()
    if (!push.ok) {
      const message = push.error || 'Full push failed'
      rememberSyncResult(message, message)
      return message
    }
    const warnings = uniqWarnings(push.warnings || [])
    const message = withWarnings(push.pushed ? `Full push: ${push.pushed} records` : 'No local records to push', warnings)
    rememberSyncResult(message, '', warnings.join(' '))
    return message
  })
}

export async function runSync(): Promise<string> {
  return runSingleFlightSync(async () => {
    const pull = await pullFromCloud()
    if (!pull.ok) {
      const message = pull.error || 'Pull failed'
      rememberSyncResult(message, message)
      return message
    }
    const repaired = await repairLocalInvoiceNumberState()
    const sigPull = await pullSignaturesFromCloud()
    const payrollPull = await pullPayrollFromCloud()
    const deduped = await dedupeAllPayrollRuns()
    const docUpload = await pushPendingDocumentUploads()
    const push = await pushDirtyToCloud()
    const sigPush = await pushSignaturesToCloud()
    const payrollConflict = (push.warnings || []).some((w) =>
      w.includes('"staff"') || w.includes('"staff_advances"') || w.includes('"payroll_runs"'),
    )
    const payrollPush = payrollConflict
      ? { ok: false, error: undefined }
      : await pushPayrollToCloud()
    if (!push.ok) {
      const message = push.error || 'Sync failed'
      rememberSyncResult(message, message)
      return message
    }
    const docCached = await cacheRecentRemoteDocuments(8)
    if (pull.pulled > 0 || sigPull.restored > 0 || payrollPull.restored > 0 || deduped > 0) await reloadAllStores()
    const parts: string[] = []
    if (pull.pulled) parts.push(`pulled ${pull.pulled}`)
    if (repaired) parts.push('next bill no updated')
    if (push.pushed) parts.push(`pushed ${push.pushed}`)
    if (sigPull.restored) parts.push(`signatures pulled ${sigPull.restored}`)
    if (sigPush.ok) parts.push('signatures backed up')
    if (payrollPull.restored) parts.push(`payroll pulled ${payrollPull.restored}`)
    if (deduped) parts.push(`payroll deduped ${deduped}`)
    if (payrollPush.ok) parts.push('payroll backed up')
    if (docUpload.uploaded) parts.push(`docs uploaded ${docUpload.uploaded}`)
    if (docCached) parts.push(`docs cached ${docCached}`)
    const auth = useAuthStore()
    const warnings = uniqWarnings([
      ...(pull.warnings || []),
      ...(push.warnings || []),
      ...(sigPull.error ? [`Signature cloud pull: ${sigPull.error}`] : []),
      ...(sigPush.error && auth.canSync ? [`Signature cloud: ${sigPush.error}`] : []),
      ...(payrollPull.error ? [`Payroll cloud pull: ${payrollPull.error}`] : []),
      ...(payrollPush.error && auth.canSync ? [`Payroll cloud: ${payrollPush.error}`] : []),
    ])
    const message = withWarnings(parts.length ? `Synced (${parts.join(', ')})` : 'Already up to date', warnings)
    rememberSyncResult(message, '', warnings.join(' '))
    return message
  })
}

let realtimeChannel: RealtimeChannel | null = null
let syncDebounce: ReturnType<typeof setTimeout> | null = null

/** After a local save — wait briefly so rapid edits batch into one sync. */
export const AUTO_SYNC_AFTER_CHANGE_MS = 3000
/** Safety net while the app is open and online. */
export const AUTO_SYNC_INTERVAL_MS = 30_000

let autoSyncAfterChangeTimer: ReturnType<typeof setTimeout> | null = null
let autoSyncIntervalTimer: ReturnType<typeof setInterval> | null = null
let stopDirtyListener: (() => void) | null = null
let autoSyncOnMessage: ((msg: string) => void) | null = null
let autoSyncActive = false

async function runAutoSyncQuiet(): Promise<void> {
  const auth = useAuthStore()
  if (!auth.canSync || !autoSyncActive) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  try {
    const msg = await runSync()
    autoSyncOnMessage?.(msg)
  } catch (err) {
    console.warn('Auto sync failed', err)
  }
}

/** Debounced full sync after local dirty writes (bills, parties, stock, …). */
export function scheduleAutoSync(delayMs = AUTO_SYNC_AFTER_CHANGE_MS): void {
  const auth = useAuthStore()
  if (!auth.canSync || !autoSyncActive) return
  if (autoSyncAfterChangeTimer) clearTimeout(autoSyncAfterChangeTimer)
  autoSyncAfterChangeTimer = setTimeout(() => {
    autoSyncAfterChangeTimer = null
    void runAutoSyncQuiet()
  }, delayMs)
}

function onVisibilityForAutoSync() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'visible') scheduleAutoSync(800)
}

/**
 * Start background sync for all modules:
 * - ~3s after any local dirty save
 * - every 30s while the tab is visible
 * Realtime pull from other devices stays separate (1.5s debounce).
 */
export function startAutoSync(onSynced?: (msg: string) => void): void {
  stopAutoSync()
  autoSyncActive = true
  autoSyncOnMessage = onSynced || null
  stopDirtyListener = onLocalDirty(() => scheduleAutoSync())
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityForAutoSync)
  }
  autoSyncIntervalTimer = setInterval(() => {
    void runAutoSyncQuiet()
  }, AUTO_SYNC_INTERVAL_MS)
}

export function stopAutoSync(): void {
  autoSyncActive = false
  autoSyncOnMessage = null
  stopDirtyListener?.()
  stopDirtyListener = null
  if (autoSyncAfterChangeTimer) clearTimeout(autoSyncAfterChangeTimer)
  autoSyncAfterChangeTimer = null
  if (autoSyncIntervalTimer) clearInterval(autoSyncIntervalTimer)
  autoSyncIntervalTimer = null
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityForAutoSync)
  }
}

/** Listen for remote DB changes and debounce-pull (multi-device sync). */
export function startCloudRealtime(onSynced?: (msg: string) => void): () => void {
  const auth = useAuthStore()
  const sb = getSupabase()
  stopCloudRealtime()
  if (!sb || !auth.orgId) return () => {}

  const orgId = auth.orgId
  const channel = sb.channel(`pama-org-${orgId}`)
  for (const table of Object.values(TABLE_MAP)) {
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table, filter: `org_id=eq.${orgId}` },
      () => {
        if (syncDebounce) clearTimeout(syncDebounce)
        syncDebounce = setTimeout(async () => {
          const msg = await runSync()
          onSynced?.(msg)
        }, 1500)
      },
    )
  }
  channel.subscribe()
  realtimeChannel = channel
  return stopCloudRealtime
}

export function stopCloudRealtime() {
  const sb = getSupabase()
  if (realtimeChannel && sb) sb.removeChannel(realtimeChannel)
  realtimeChannel = null
  if (syncDebounce) clearTimeout(syncDebounce)
  syncDebounce = null
}
