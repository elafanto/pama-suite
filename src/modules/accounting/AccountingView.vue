<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useFirmStore } from '@/stores/firm'
import { useAccountingStore } from '@/stores/accounting'
import { useInvoiceStore } from '@/stores/invoices'
import { usePartyStore } from '@/stores/parties'
import { usePurchaseStore } from '@/stores/purchases'
import { usePartyAdvanceStore } from '@/stores/partyAdvances'
import { useSettingsStore } from '@/stores/settings'
import { cashBookFromVouchers, customerReceivableSummary } from '@/services/reports'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { buildPartyLedger, debtorControlGap, partyLedgerOptions, type PartyLedgerMode, type PartyLedgerPartyOption } from '@/services/partyLedger'
import { fifoShiftText, liveCustomerSettlements, settlementForParty } from '@/services/livePayStatus'
import { isOnAccountVoucher, parseOnAccountRef } from '@/services/onAccount'
import { orphanPaidBills } from '@/services/paymentRegistry'
import { scanVoucherImage, fileToBase64, type VoucherScanResult } from '@/services/aiScanner'
import {
  attachDocumentFromFile,
  openEntityDocument,
  downloadEntityDocument,
  shareEntityDocumentWhatsApp,
} from '@/services/documentAttachments'
import { db } from '@/data/db'
import PpModal from '@/components/PpModal.vue'
import type { Account, Voucher, LedgerEntry } from '@/types/models'

// Stores
const firmStore = useFirmStore()
const accountingStore = useAccountingStore()
const invoiceStore = useInvoiceStore()
const partyStore = usePartyStore()
const purchaseStore = usePurchaseStore()
const partyAdvanceStore = usePartyAdvanceStore()
const settingsStore = useSettingsStore()
const route = useRoute()

// Navigation state
type TabType = 'reports' | 'ledger' | 'partyLedger' | 'debtors' | 'cashbook' | 'vouchers' | 'accounts'
const activeTab = ref<TabType>('reports')
const voucherScanStatus = ref('')
const voucherScanLoading = ref(false)
const pendingVoucherScanFile = ref<File | null>(null)
const voucherHasDoc = ref<Record<string, boolean>>({})

// Report selection state
type ReportType = 'trial' | 'pl' | 'bs'
const activeReport = ref<ReportType>('trial')
const reportAsOnDate = ref(new Date().toISOString().slice(0, 10))
const reportFromDate = ref(new Date().toISOString().slice(0, 7) + '-01')

// Ledger card filter state
const selectedLedgerAccountId = ref('')
const ledgerFromDate = ref(new Date().toISOString().slice(0, 7) + '-01')
const ledgerToDate = ref(new Date().toISOString().slice(0, 10))

// Party ledger filter state
const partyLedgerMode = ref<PartyLedgerMode>('both')
const partyLedgerPartyKey = ref('')
const partyLedgerMonth = ref('')
const partyLedgerFromDate = ref(new Date().toISOString().slice(0, 7) + '-01')
const partyLedgerToDate = ref(new Date().toISOString().slice(0, 10))
const partyLedgerPendingOnly = ref(false)
const partyLedgerMinAmount = ref<number | null>(null)
const partyLedgerMaxAmount = ref<number | null>(null)
const partyLedgerMinOutstanding = ref<number | null>(null)
const partyLedgerMaxOutstanding = ref<number | null>(null)

const selectedCashBookAccountId = ref('')

// Voucher list filter state
const voucherFilterType = ref<Voucher['type'] | 'ALL'>('ALL')

// Modals state
const showAccountModal = ref(false)
const showVoucherModal = ref(false)
const showVoucherDetailModal = ref(false)

const editingAccount = ref<Account | null>(null)
const selectedVoucher = ref<Voucher | null>(null)

// Forms State
const initialAccountForm = () => ({
  code: '',
  name: '',
  group: 'Indirect Expense',
  normal: 'Dr' as 'Dr' | 'Cr',
  open_bal_dr: 0,
  open_bal_cr: 0
})
const accountForm = reactive(initialAccountForm())

// Voucher Form State
type VoucherFormType = 'PV' | 'RV' | 'CV' | 'JV'
const voucherFormType = ref<VoucherFormType>('PV')
const voucherForm = reactive({
  date: new Date().toISOString().slice(0, 10),
  narration: '',
  payeeName: '',
  amount: 0,
  debitAccId: '',
  creditAccId: '',
  entries: [] as Array<{ accountId: string; debit: number; credit: number }>
})

// Cash/Bank account filter computed
const cashBankAccounts = computed(() => {
  return accountingStore.accounts.filter(a => 
    a.group === 'Current Assets' && 
    (a.code === '1001' || a.code === '1002' || a.name.toLowerCase().includes('bank') || a.name.toLowerCase().includes('cash'))
  )
})

// Helper functions
const n2 = (val: number | null | undefined) => (val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function moneyOrDash(val: number | null) {
  return val == null ? '—' : `₹${n2(val)}`
}

function getAccountLabel(accountId: string) {
  const a = accountingStore.accounts.find(x => x.id === accountId)
  return a ? `${a.code} — ${a.name}` : accountId
}

// Reload when active firm changes
watch(() => firmStore.activeFirmId, () => {
  accountingStore.load()
  invoiceStore.load()
  partyStore.load()
  purchaseStore.load()
  selectedLedgerAccountId.value = ''
  partyLedgerPartyKey.value = ''
})

// Account form actions
function openNewAccount() {
  editingAccount.value = null
  Object.assign(accountForm, initialAccountForm())
  
  // Predict next code
  const lastAcc = [...accountingStore.accounts].sort((a, b) => b.code.localeCompare(a.code))[0]
  if (lastAcc) {
    const codeNum = parseInt(lastAcc.code)
    if (!isNaN(codeNum)) {
      accountForm.code = String(codeNum + 1)
    }
  }
  showAccountModal.value = true
}

function editAccount(acc: Account) {
  editingAccount.value = acc
  accountForm.code = acc.code
  accountForm.name = acc.name
  accountForm.group = acc.group
  accountForm.normal = acc.normal
  accountForm.open_bal_dr = acc.open_bal_dr
  accountForm.open_bal_cr = acc.open_bal_cr
  showAccountModal.value = true
}

async function saveAccount() {
  if (!accountForm.name.trim()) {
    alert('Account name is required')
    return
  }
  if (!accountForm.code.trim()) {
    alert('Account code is required')
    return
  }

  // Validate duplicate code
  const duplicate = accountingStore.accounts.find(a => a.code === accountForm.code && (!editingAccount.value || a.id !== editingAccount.value.id))
  if (duplicate) {
    alert(`Account code ${accountForm.code} is already in use by "${duplicate.name}"`)
    return
  }

  if (editingAccount.value) {
    await accountingStore.updateAccount(editingAccount.value.id, {
      code: accountForm.code.trim(),
      name: accountForm.name.trim(),
      group: accountForm.group,
      normal: accountForm.normal,
      open_bal_dr: accountForm.open_bal_dr,
      open_bal_cr: accountForm.open_bal_cr
    })
    alert('Account updated.')
  } else {
    await accountingStore.addAccount({
      code: accountForm.code.trim(),
      name: accountForm.name.trim(),
      group: accountForm.group,
      normal: accountForm.normal,
      open_bal_dr: accountForm.open_bal_dr,
      open_bal_cr: accountForm.open_bal_cr
    })
    alert('Account created.')
  }
  showAccountModal.value = false
}

async function removeAccount(acc: Account) {
  if (acc.is_system) {
    alert('System accounts cannot be deleted.')
    return
  }
  if (confirm(`Are you sure you want to delete account "${acc.name}"?`)) {
    await accountingStore.removeAccount(acc.id)
    alert('Account deleted.')
  }
}

// Voucher form actions
function openNewVoucher(type: VoucherFormType) {
  voucherFormType.value = type
  pendingVoucherScanFile.value = null
  voucherScanStatus.value = ''
  voucherForm.date = new Date().toISOString().slice(0, 10)
  voucherForm.narration = ''
  voucherForm.payeeName = ''
  voucherForm.amount = 0
  voucherForm.debitAccId = accountingStore.accounts[0]?.id || ''
  voucherForm.creditAccId = accountingStore.accounts[0]?.id || ''
  voucherForm.entries = []
  
  if (type === 'JV') {
    addJvRow()
    addJvRow()
  } else if (type === 'PV') {
    voucherForm.creditAccId = cashBankAccounts.value[0]?.id || ''
  } else if (type === 'RV') {
    voucherForm.debitAccId = cashBankAccounts.value[0]?.id || ''
  }
  showVoucherModal.value = true
}

function addJvRow() {
  voucherForm.entries.push({
    accountId: accountingStore.accounts[0]?.id || '',
    debit: 0,
    credit: 0
  })
}

function removeJvRow(idx: number) {
  voucherForm.entries.splice(idx, 1)
  if (voucherForm.entries.length < 2) addJvRow()
}

// Compute JV balance totals
const jvTotals = computed(() => {
  return voucherForm.entries.reduce((totals, row) => {
    totals.dr += row.debit || 0
    totals.cr += row.credit || 0
    return totals
  }, { dr: 0, cr: 0 })
})

async function saveVoucher() {
  if (!voucherForm.narration.trim()) {
    alert('Narration is required')
    return
  }

  let ledgerEntries: LedgerEntry[] = []
  let calculatedType: Voucher['type'] = 'JOURNAL'

  if (voucherFormType.value === 'JV') {
    const drTotal = Math.round(jvTotals.value.dr * 100) / 100
    const crTotal = Math.round(jvTotals.value.cr * 100) / 100
    
    if (Math.abs(drTotal - crTotal) > 0.01) {
      alert(`Journal Voucher is not balanced! Total Debit (₹${n2(drTotal)}) must equal Total Credit (₹${n2(crTotal)}).`)
      return
    }

    const validEntries = voucherForm.entries.filter(e => e.debit > 0 || e.credit > 0)
    if (validEntries.length < 2) {
      alert('A Journal Voucher must have at least 2 entries.')
      return
    }

    ledgerEntries = validEntries.map(e => ({
      accountId: e.accountId,
      accountName: accountingStore.accounts.find(x => x.id === e.accountId)?.name || '',
      debit: e.debit,
      credit: e.credit
    }))
    calculatedType = 'JOURNAL'
  } else {
    if (voucherForm.amount <= 0) {
      alert('Voucher amount must be greater than zero.')
      return
    }
    if (!voucherForm.debitAccId || !voucherForm.creditAccId) {
      alert('Please select both debit and credit accounts')
      return
    }
    if (voucherForm.debitAccId === voucherForm.creditAccId) {
      alert('Debit and credit accounts must be different')
      return
    }

    const drAcc = accountingStore.accounts.find(x => x.id === voucherForm.debitAccId)
    const crAcc = accountingStore.accounts.find(x => x.id === voucherForm.creditAccId)

    ledgerEntries = [
      {
        accountId: voucherForm.debitAccId,
        accountName: drAcc?.name || '',
        debit: voucherForm.amount,
        credit: 0
      },
      {
        accountId: voucherForm.creditAccId,
        accountName: crAcc?.name || '',
        debit: 0,
        credit: voucherForm.amount
      }
    ]

    if (voucherFormType.value === 'PV') calculatedType = 'PAYMENT'
    else if (voucherFormType.value === 'RV') calculatedType = 'RECEIPT'
    else if (voucherFormType.value === 'CV') calculatedType = 'CONTRA'
  }

  const completeNarration = voucherForm.payeeName 
    ? `${voucherForm.payeeName} | ${voucherForm.narration}` 
    : voucherForm.narration

  const voucher = await accountingStore.postVoucher(
    voucherForm.date,
    calculatedType,
    completeNarration,
    ledgerEntries
  )

  let docAttached = false
  if (pendingVoucherScanFile.value) {
    const partyName = voucherForm.payeeName?.trim()
      || completeNarration.split('|')[0]?.trim()
      || 'Voucher'
    await attachDocumentFromFile({
      file: pendingVoucherScanFile.value,
      entityType: 'voucher',
      entityId: voucher.id,
      partyName,
      docNo: voucher.voucher_no,
      docDate: voucher.date,
    })
    voucherHasDoc.value[voucher.id] = true
    docAttached = true
    pendingVoucherScanFile.value = null
  }

  showVoucherModal.value = false
  alert(docAttached
    ? 'Voucher posted + scan file archived (compressed & cloud).'
    : 'Voucher posted successfully!')
}

async function removeVoucher(id: string) {
  if (confirm('Are you sure you want to delete this voucher? The scan file will move to the Recycle Bin.')) {
    await accountingStore.deleteVoucherById(id)
    await loadVoucherDocFlags()
    alert('Voucher deleted.')
  }
}

// Financial reports computed
const trialBalanceReport = computed(() => {
  return accountingStore.getTrialBalance(reportAsOnDate.value)
})

const ledgerHealth = computed(() => accountingStore.verifyTrialBalance(reportAsOnDate.value))
const rebuilding = ref(false)
const repairing = ref(false)
async function doRebuildLedger() {
      if (!confirm('Rebuild ledger from live invoices & purchases?\n\nSale and purchase vouchers will be recreated. Existing payment and receipt records will not be deleted.')) return
  rebuilding.value = true
  try {
    const r = await accountingStore.rebuildLedger()
    alert(`Ledger rebuilt ✓\n${r.invoices} live invoices + ${r.purchases} purchases re-posted. Cancelled bills excluded.`)
  } finally {
    rebuilding.value = false
  }
}

async function doRepairPayments() {
  if (!confirm('Save old bill payments using the on-account method?\n\nAmount, date, and the paid amount on the bill stay the same. No payment will be deleted. A receipt that already exists will not be copied again.')) return
  repairing.value = true
  try {
    const r = await accountingStore.repairMissingPaymentVouchers()
    alert(`Saved.\n${r.retagged} existing receipt(s) kept as on account.\n${r.invoices + r.purchases} bill(s) had no voucher; the same amount was posted as a separate receipt.\n\nThe paid amount on the bill did not change.`)
  } finally {
    repairing.value = false
  }
}

const plReport = computed(() => {
  return accountingStore.getProfitAndLoss(reportAsOnDate.value)
})

const bsReport = computed(() => {
  return accountingStore.getBalanceSheet(reportAsOnDate.value)
})

// Ledger details computed
const ledgerCardDetails = computed(() => {
  if (!selectedLedgerAccountId.value) return null
  return accountingStore.getLedgerDetails(
    selectedLedgerAccountId.value,
    ledgerFromDate.value,
    ledgerToDate.value
  )
})

const partyLedgerOptionRows = computed(() =>
  partyLedgerOptions(
    partyStore.list,
    invoiceStore.list,
    purchaseStore.list,
    firmStore.activeFirmId,
    partyLedgerMode.value,
  ),
)

function partyLedgerOptionKey(option: PartyLedgerPartyOption) {
  return `${option.source}:${option.id || option.name}`
}

function applyLedgerRoute() {
  if (String(route.query.tab || '') === 'partyLedger') activeTab.value = 'partyLedger'
  const id = String(route.query.partyId || '')
  if (!id) return
  const opt = partyLedgerOptionRows.value.find((option) => option.id === id)
  if (opt) partyLedgerPartyKey.value = partyLedgerOptionKey(opt)
}

watch(
  () => [route.query.tab, route.query.partyId, partyLedgerOptionRows.value.length],
  () => applyLedgerRoute(),
  { immediate: true },
)

const selectedPartyLedgerOption = computed(() =>
  partyLedgerOptionRows.value.find((option) => partyLedgerOptionKey(option) === partyLedgerPartyKey.value) || null,
)

function amountFilter(value: unknown) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

const partyLedgerResult = computed(() => buildPartyLedger(invoiceStore.list, purchaseStore.list, {
  firmId: firmStore.activeFirmId,
  mode: partyLedgerMode.value,
  partyId: selectedPartyLedgerOption.value?.source === 'party' ? selectedPartyLedgerOption.value.id : undefined,
  partyName: selectedPartyLedgerOption.value?.name,
  month: partyLedgerMonth.value || undefined,
  from: partyLedgerMonth.value ? undefined : partyLedgerFromDate.value || undefined,
  to: partyLedgerMonth.value ? undefined : partyLedgerToDate.value || undefined,
  pendingOnly: partyLedgerPendingOnly.value,
  minAmount: amountFilter(partyLedgerMinAmount.value),
  maxAmount: amountFilter(partyLedgerMaxAmount.value),
  minOutstanding: amountFilter(partyLedgerMinOutstanding.value),
  maxOutstanding: amountFilter(partyLedgerMaxOutstanding.value),
}, accountingStore.vouchers, partyAdvanceStore.list, {
  parties: partyStore.list,
  lockedSalesMonths: firmStore.lockedSalesMonths,
}))

const showHisab = ref(false)
const onAcctAmount = ref<number | null>(null)
const onAcctDate = ref(new Date().toISOString().slice(0, 10))
const onAcctAccount = ref('Bank Account (Primary)')
const onAcctUtr = ref('')
const onAcctNote = ref('')
const onAcctBusy = ref(false)

const selectedPartyRecord = computed(() => {
  const id = selectedPartyLedgerOption.value?.source === 'party' ? selectedPartyLedgerOption.value.id : ''
  if (!id) return null
  return partyStore.list.find((party) => party.id === id) || null
})

const onAccountMode = computed<'customer' | 'vendor'>(() => {
  if (partyLedgerMode.value === 'vendor') return 'vendor'
  if (partyLedgerMode.value === 'customer') return 'customer'
  const party = selectedPartyRecord.value
  if (party && !party.roles.includes('customer') && party.roles.includes('vendor')) return 'vendor'
  return 'customer'
})

const partySettlement = computed(() => {
  const id = selectedPartyRecord.value?.id
  if (!id) return null
  return partyLedgerResult.value.settlements.find((row) => row.partyId === id && row.mode === onAccountMode.value)
    || partyLedgerResult.value.settlements.find((row) => row.partyId === id)
    || null
})

const partyOnAccountVouchers = computed(() => {
  const id = selectedPartyRecord.value?.id
  if (!id) return []
  return accountingStore.vouchers
    .filter((voucher) => {
      if (!isOnAccountVoucher(voucher)) return false
      return parseOnAccountRef(voucher.ref_id)?.partyId === id
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.voucher_no.localeCompare(a.voucher_no))
})

const partyOpenAdvances = computed(() => {
  const party = selectedPartyRecord.value
  if (!party) return []
  const want = onAccountMode.value === 'customer' ? 'in' : 'out'
  return partyAdvanceStore.list.filter((adv) => {
    if (adv.is_deleted || adv.status === 'reversed') return false
    if ((adv.remaining || 0) <= 0.01) return false
    if (adv.direction !== want) return false
    return adv.party_id === party.id || adv.party_name === party.name
  })
})

async function saveOnAccount() {
  const party = selectedPartyRecord.value
  if (!party) return alert('Choose a saved party first.')
  const amount = Number(onAcctAmount.value)
  if (!Number.isFinite(amount) || amount <= 0) return alert('Enter an amount.')
  const date = onAcctDate.value || new Date().toISOString().slice(0, 10)
  const later = partyOnAccountVouchers.value.some((voucher) => voucher.date.slice(0, 10) > date)
  if (later && !confirm('A receipt already exists after this date. An earlier date can shift later settled bills. Save anyway?')) return
  onAcctBusy.value = true
  try {
    await accountingStore.postOnAccount({
      partyId: party.id,
      partyName: party.name,
      mode: onAccountMode.value,
      amount,
      date,
      accountName: onAcctAccount.value,
      utr: onAcctUtr.value,
      note: onAcctNote.value,
    })
    onAcctAmount.value = null
    onAcctUtr.value = ''
    onAcctNote.value = ''
    showHisab.value = true
  } finally {
    onAcctBusy.value = false
  }
}

async function removeAdvance(id: string) {
  if (!confirm('Remove this advance?\n\nIf the full payment already has a separate receipt, this is extra credit. Removing it will increase the party balance.')) return
  try {
    await partyAdvanceStore.reverse(id)
    await accountingStore.load()
  } catch (err: any) {
    alert(err?.message || 'Could not remove the advance.')
  }
}

async function removeOnAccount(id: string) {
  const voucher = accountingStore.vouchers.find((row) => row.id === id)
  const partyId = voucher ? parseOnAccountRef(voucher.ref_id)?.partyId : undefined
  const before = liveCustomerSettlements({
    firmId: firmStore.activeFirmId,
    invoices: invoiceStore.list,
    purchases: purchaseStore.list,
    vouchers: accountingStore.vouchers,
    advances: partyAdvanceStore.list,
    parties: partyStore.list,
    lockedSalesMonths: firmStore.lockedSalesMonths,
  })
  const after = liveCustomerSettlements({
    firmId: firmStore.activeFirmId,
    invoices: invoiceStore.list,
    purchases: purchaseStore.list,
    vouchers: accountingStore.vouchers,
    advances: partyAdvanceStore.list,
    parties: partyStore.list,
    lockedSalesMonths: firmStore.lockedSalesMonths,
    omitVoucherId: id,
  })
  const shift = fifoShiftText(settlementForParty(before, partyId), settlementForParty(after, partyId))
  if (!confirm(
    `Remove this receipt?\n\n${shift || 'Status will be recalculated from the remaining receipts.'}\n\nThe bill amount will not change.`,
  )) return
  await accountingStore.deleteVoucherById(id)
}

const partyLedgerWarningsShown = computed(() => {
  const all = partyLedgerResult.value.warnings
  return all.length <= 12 ? all : all.slice(0, 12)
})

const partyLedgerWarningsMore = computed(() => {
  const n = partyLedgerResult.value.warnings.length
  return n <= 12 ? 0 : n - 12
})

function exportPartyLedgerCsv() {
  const headers = ['Date', 'Ref No', 'Mode', 'Party', 'Type', 'Narration', 'Debit', 'Credit', 'Balance', 'Outstanding then', 'Status']
  const rows = partyLedgerResult.value.rows.map((row) => [
    row.date,
    row.refNo,
    row.mode,
    row.partyName,
    row.type,
    row.narration,
    n2(row.debit),
    n2(row.credit),
    row.balance == null ? '' : n2(row.balance),
    n2(row.outstanding),
    row.payStatus,
  ])
  const csv = [headers, ...rows].map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `Party_Ledger_${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(a.href)
}

function printPartyLedger() {
  window.print()
}

function sharePartyLedgerWhatsApp() {
  const party = selectedPartyLedgerOption.value?.name || 'Party'
  const lines = [
    `${party} statement`,
    `Outstanding now: ₹${n2(partyLedgerResult.value.totals.outstanding)}`,
    '',
    ...partyLedgerResult.value.rows.slice(0, 40).map((row) => (
      `${row.date} ${row.refNo} ${row.type} Dr ${n2(row.debit)} Cr ${n2(row.credit)} Bal ${row.balance == null ? '—' : n2(row.balance)}`
    )),
  ]
  window.open(`https://wa.me/?text=${encodeURIComponent(lines.join('\n'))}`, '_blank')
}

function warnOrphanPayments() {
  const warnings = orphanPaidBills({
    invoices: invoiceStore.list,
    purchases: purchaseStore.list,
    vouchers: accountingStore.vouchers,
  })
  if (!warnings.length) return
  if (sessionStorage.getItem('pama-orphan-payment-alert')) return
  sessionStorage.setItem('pama-orphan-payment-alert', '1')
  alert(`${warnings.length} bill(s) have amount paid but no voucher.\n\nUse Repair Payments to create the voucher.\n\n${warnings.slice(0, 8).join('\n')}`)
}

// Voucher logs filtered computed
const filteredVouchers = computed(() => {
  return accountingStore.vouchers.filter(v => {
    if (voucherFilterType.value === 'ALL') return true
    return v.type === voucherFilterType.value
  })
})

function viewVoucherDetail(v: Voucher) {
  selectedVoucher.value = v
  showVoucherDetailModal.value = true
}

const customerLedgerRows = computed(() => {
  const firmId = firmStore.activeFirmId
  return customerReceivableSummary(invoiceStore.list.filter(i => i.firm_id === firmId && isInvoiceActive(i)))
})

const customerBooks = computed(() => buildPartyLedger(
  invoiceStore.list,
  [],
  { firmId: firmStore.activeFirmId, mode: 'customer' },
  accountingStore.vouchers,
  partyAdvanceStore.list,
  {
    parties: partyStore.list,
    lockedSalesMonths: firmStore.lockedSalesMonths,
  },
))

const debtorAccount = computed(() => {
  const firmId = firmStore.activeFirmId
  return accountingStore.accounts.find((a) => a.id === `${firmId}_1003` || a.code === '1003') || null
})

const debtorGl = computed(() => {
  const acc = debtorAccount.value
  if (!acc) return { net: 0, opening: 0 }
  const row = accountingStore.getTrialBalance().find((r) => r.account.id === acc.id)
  const net = Math.round(((row?.dr || 0) - (row?.cr || 0)) * 100) / 100
  const opening = Math.round(((acc.open_bal_dr || 0) - (acc.open_bal_cr || 0)) * 100) / 100
  return { net, opening }
})

const openCustomerAdvanceTotal = computed(() => {
  const firmId = firmStore.activeFirmId
  return Math.round(partyAdvanceStore.list
    .filter((a) => a.firm_id === firmId && !a.is_deleted && a.status !== 'reversed' && a.direction === 'in')
    .reduce((sum, a) => sum + (Number(a.remaining) || 0), 0) * 100) / 100
})

const billMath = computed(() => customerLedgerRows.value.reduce(
  (acc, row) => {
    acc.billed += row.billed
    acc.received += row.received
    acc.credits += row.credits
    acc.outstanding += row.outstanding
    return acc
  },
  { billed: 0, received: 0, credits: 0, outstanding: 0 },
))

const billActualTotal = computed(() => Math.round(billMath.value.outstanding * 100) / 100)

const debtorClosings = computed(() =>
  customerBooks.value.closings
    .filter((row) => Math.abs(row.balance) > 0.01 || row.outstanding > 0.01)
    .sort((a, b) => b.outstanding - a.outstanding || a.partyName.localeCompare(b.partyName)),
)

const debtorGapLines = computed(() => {
  const gl = debtorGl.value.net
  const opening = debtorGl.value.opening
  const khata = customerBooks.value.totals.balance || 0
  const collect = customerBooks.value.totals.outstanding
  const actual = billActualTotal.value
  const advances = openCustomerAdvanceTotal.value
  const missingVoucher = customerBooks.value.totals.unvouchered
  const apart = Math.abs(gl - khata) > 0.5
    || Math.abs(gl - actual) > 0.5
    || Math.abs(khata - actual) > 0.5
    || Math.abs(khata - collect) > 0.5
  if (!apart) return []
  const lines: string[] = []
  if (Math.abs(opening) > 0.5) lines.push(`Sundry Debtors opening ₹${n2(opening)} is not on the party ledger.`)
  if (advances > 0.5) lines.push(`Open customer advance ₹${n2(advances)} is a credit on the party ledger. It is not posted to the account until applied to a bill.`)
  if (missingVoucher > 0.5) lines.push(`₹${n2(missingVoucher)} is marked paid on bills but has no voucher. The remaining bill balance will look lower. Use Repair Payments to create the voucher.`)
  const gap = debtorControlGap({ glNet: gl, opening, khataBalance: khata, openAdvances: advances })
  if (Math.abs(gap) > 0.5) lines.push(`The account and the party ledger still differ by ₹${n2(gap)}. This may be a manual journal, or a missing sales voucher. On Trial Balance, try Rebuild sale/purchase.`)
  if (Math.abs(khata - collect) > 0.5) lines.push(`Party ledger balance ₹${n2(khata)}, to collect ₹${n2(collect)}. If the advance exceeds the bills, the balance stays negative and outstanding is zero.`)
  if (!lines.length) lines.push(`Account ₹${n2(gl)}, party ledger ₹${n2(khata)}, remaining on bills ₹${n2(actual)}.`)
  return lines
})

const partyLedgerClosingNote = computed(() => {
  const result = partyLedgerResult.value
  const balance = result.totals.balance
  if (balance == null) return ''
  const out = result.totals.outstanding
  if (result.rows.length === 0 && Math.abs(balance) > 0.01) {
    return 'No entries in this period. The closing is carried forward, so the balance will not show as zero.'
  }
  if (Math.abs(balance - out) > 0.5) {
    return 'Closing is each party’s balance to date. Outstanding is the amount to collect or pay today, and it does not go below zero.'
  }
  return ''
})

function trialNet(row: { dr: number; cr: number }) {
  return Math.round((row.dr - row.cr) * 100) / 100
}

const trialNetRows = computed(() =>
  trialBalanceReport.value
    .map((row) => ({ ...row, net: trialNet(row) }))
    .filter((row) => Math.abs(row.net) > 0.005),
)

const trialNetDr = computed(() => trialNetRows.value.reduce((sum, row) => sum + (row.net > 0 ? row.net : 0), 0))
const trialNetCr = computed(() => trialNetRows.value.reduce((sum, row) => sum + (row.net < 0 ? -row.net : 0), 0))

const cashBookRows = computed(() => cashBookFromVouchers(accountingStore.vouchers, {
  accounts: cashBankAccounts.value,
  accountIds: selectedCashBookAccountId.value ? [selectedCashBookAccountId.value] : undefined,
}))

async function loadVoucherDocFlags() {
  const firmId = firmStore.activeFirmId
  const rows = await db.document_attachments
    .where('firm_id')
    .equals(firmId)
    .filter((r) => !r.is_deleted && r.entity_type === 'voucher')
    .toArray()
  const map: Record<string, boolean> = {}
  for (const row of rows) map[row.entity_id] = true
  voucherHasDoc.value = map
}

async function onVoucherScanFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  voucherScanLoading.value = true
  voucherScanStatus.value = 'Scanning voucher…'
  pendingVoucherScanFile.value = null
  try {
    const { base64, mime } = await fileToBase64(file, { allowImages: true, allowPdf: false })
    const r = await scanVoucherImage(settingsStore.geminiKey, base64, mime)
    applyVoucherScan(r)
    pendingVoucherScanFile.value = file
    voucherScanStatus.value = 'Done — fields filled. The file will be archived when the voucher is posted.'
  } catch (err: unknown) {
    pendingVoucherScanFile.value = null
    voucherScanStatus.value = err instanceof Error ? err.message : 'Scan failed'
  } finally {
    voucherScanLoading.value = false
    input.value = ''
  }
}

function applyVoucherScan(r: VoucherScanResult) {
  if (r.date) voucherForm.date = r.date
  if (r.narration) voucherForm.narration = r.narration
  if (r.payeeName) voucherForm.payeeName = r.payeeName
  if (r.amount) voucherForm.amount = r.amount
  if (r.type === 'PV' || r.type === 'RV' || r.type === 'JV' || r.type === 'CV') {
    voucherFormType.value = r.type
  }
  const matchAcc = (hint: string) =>
    accountingStore.accounts.find(a =>
      a.name.toLowerCase().includes(hint.toLowerCase()) || a.code === hint,
    )?.id
  if (r.debitAccount) {
    const id = matchAcc(r.debitAccount)
    if (id) voucherForm.debitAccId = id
  }
  if (r.creditAccount) {
    const id = matchAcc(r.creditAccount)
    if (id) voucherForm.creditAccId = id
  }
}

onMounted(async () => {
  await Promise.all([
    accountingStore.load(),
    invoiceStore.load(),
    partyStore.load(),
    purchaseStore.load(),
    partyAdvanceStore.load(),
  ])
  await loadVoucherDocFlags()
  warnOrphanPayments()
})

watch(() => firmStore.activeFirmId, () => { loadVoucherDocFlags() })
</script>

<template>
  <div class="max-w-7xl mx-auto space-y-6 p-4 sm:p-6">
    <!-- Header -->
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="text-2xl font-bold tracking-tight">Accounting Dashboard</h1>
        <p class="text-sm text-slate-500">Double-entry ledger book, manuals, and financial outputs</p>
      </div>
      
      <!-- Nav Tabs -->
      <div class="w-full overflow-x-auto sm:w-auto">
        <div class="flex min-w-max gap-1 rounded-lg border bg-slate-100 p-0.5 sm:min-w-0 sm:flex-wrap">
        <button 
          v-for="t in ([
            { id: 'reports', label: '📊 Financials' },
            { id: 'ledger', label: '📇 Ledgers' },
            { id: 'partyLedger', label: '👤 Party Ledger' },
            { id: 'debtors', label: '👥 Sundry Debtors' },
            { id: 'cashbook', label: '💵 Cash Book' },
            { id: 'vouchers', label: '💸 Vouchers' },
            { id: 'accounts', label: '📋 Chart of Accounts' }
          ] as const)"
          :key="t.id"
          @click="activeTab = t.id"
          class="pp-btn py-1 px-3 text-xs font-semibold rounded-md border-none cursor-pointer transition-all"
          :class="activeTab === t.id ? 'bg-white text-slate-800 shadow' : 'text-slate-500 hover:text-slate-800'"
        >
          {{ t.label }}
        </button>
        </div>
      </div>
    </div>

    <!-- TAB 1: FINANCIAL REPORTS -->
    <div v-if="activeTab === 'reports'" class="space-y-6">
      <!-- Report Header config -->
      <div class="pp-card p-6 flex flex-col md:flex-row gap-4 items-center justify-between">
        <div class="flex gap-2">
          <button 
            v-for="r in ([
              { id: 'trial', label: 'Trial Balance' },
              { id: 'pl', label: 'Profit & Loss' },
              { id: 'bs', label: 'Balance Sheet' }
            ] as const)"
            :key="r.id"
            @click="activeReport = r.id"
            class="pp-btn px-4 py-1.5 text-xs font-bold"
            :class="activeReport === r.id ? 'pp-btn-primary' : 'pp-btn-ghost'"
          >
            {{ r.label }}
          </button>
        </div>
        <div class="flex items-center gap-3 w-full md:w-auto">
          <div v-if="activeReport === 'pl'" class="flex items-center gap-2">
            <span class="text-xs font-semibold text-slate-500">From</span>
            <input type="date" v-model="reportFromDate" class="pp-input text-xs w-36" />
          </div>
          <div class="flex items-center gap-2">
            <span class="text-xs font-semibold text-slate-500">As On / To</span>
            <input type="date" v-model="reportAsOnDate" class="pp-input text-xs w-36" />
          </div>
        </div>
      </div>

      <!-- Report Area: Trial Balance -->
      <div v-if="activeReport === 'trial'" class="pp-card p-6 space-y-4">
        <div class="flex items-center justify-between gap-3 border-b pb-2 flex-wrap">
          <div>
            <h3 class="text-base font-bold text-slate-800">Trial Balance Sheet</h3>
            <p class="text-[11px] text-slate-500">Net balance, as in Tally. Sundry Debtors here is the same closing shown in Ledgers — not the gross debit.</p>
          </div>
          <div class="flex items-center gap-2">
            <span :class="['pp-badge', ledgerHealth.balanced ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700']">
              {{ ledgerHealth.balanced ? '✓ Balanced' : `⚠ Off by ₹${n2(Math.abs(ledgerHealth.diff))}` }}
            </span>
            <button class="pp-btn pp-btn-ghost !py-1.5" :disabled="rebuilding || repairing" @click="doRepairPayments">
              {{ repairing ? 'Saving…' : 'Save old payments' }}
            </button>
            <button class="pp-btn pp-btn-ghost !py-1.5" :disabled="rebuilding || repairing" @click="doRebuildLedger">
              {{ rebuilding ? 'Rebuilding…' : 'Rebuild sale/purchase only' }}
            </button>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b text-slate-500 font-semibold text-xs uppercase bg-slate-50">
                <th class="py-2.5 px-4 w-28">Acc Code</th>
                <th class="py-2.5 px-4">Account Name</th>
                <th class="py-2.5 px-4">Account Group</th>
                <th class="py-2.5 px-4 text-right w-36">Debit (Dr)</th>
                <th class="py-2.5 px-4 text-right w-36">Credit (Cr)</th>
              </tr>
            </thead>
            <tbody class="divide-y text-sm">
              <tr 
                v-for="row in trialNetRows" 
                :key="row.account.id"
                class="hover:bg-slate-50/50"
              >
                <td class="py-2 px-4 font-mono text-slate-500">{{ row.account.code }}</td>
                <td class="py-2 px-4 font-medium">{{ row.account.name }}</td>
                <td class="py-2 px-4 text-slate-500 text-xs">{{ row.account.group }}</td>
                <td class="py-2 px-4 text-right font-mono font-medium text-blue-700">
                  {{ row.net > 0 ? `₹${n2(row.net)}` : '-' }}
                </td>
                <td class="py-2 px-4 text-right font-mono font-medium text-amber-700">
                  {{ row.net < 0 ? `₹${n2(-row.net)}` : '-' }}
                </td>
              </tr>
              <tr class="font-bold bg-slate-50 text-base">
                <td colspan="3" class="py-3 px-4 text-right text-slate-600">Total Sum:</td>
                <td class="py-3 px-4 text-right font-mono text-blue-800">
                  ₹{{ n2(trialNetDr) }}
                </td>
                <td class="py-3 px-4 text-right font-mono text-amber-800">
                  ₹{{ n2(trialNetCr) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Report Area: Profit & Loss -->
      <div v-if="activeReport === 'pl'" class="grid grid-cols-1 md:grid-cols-2 gap-6">
        <!-- Left Column: Incomes & Direct Expenses -->
        <div class="space-y-6">
          <div class="pp-card p-6 space-y-4">
            <h3 class="text-sm font-bold text-slate-500 uppercase tracking-wider border-b pb-2">Sales Income</h3>
            <table class="w-full text-sm">
              <tbody class="divide-y">
                <tr v-for="r in plReport.income.filter(row => row.cr - row.dr > 0)" :key="r.account.id">
                  <td class="py-2 font-medium">{{ r.account.name }}</td>
                  <td class="py-2 text-right font-mono text-emerald-600">₹{{ n2(r.cr - r.dr) }}</td>
                </tr>
                <tr class="font-bold text-slate-800">
                  <td class="py-3">Total Income</td>
                  <td class="py-3 text-right font-mono text-emerald-700">₹{{ n2(plReport.totalIncome) }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="pp-card p-6 space-y-4">
            <h3 class="text-sm font-bold text-slate-500 uppercase tracking-wider border-b pb-2">Direct Expenses</h3>
            <table class="w-full text-sm">
              <tbody class="divide-y">
                <tr v-for="r in plReport.dirExp.filter(row => row.dr - row.cr > 0)" :key="r.account.id">
                  <td class="py-2 font-medium">{{ r.account.name }}</td>
                  <td class="py-2 text-right font-mono text-rose-600">₹{{ n2(r.dr - r.cr) }}</td>
                </tr>
                <tr class="font-bold text-slate-800 bg-slate-50 p-2">
                  <td class="py-3 pl-2">Total Direct Expenses</td>
                  <td class="py-3 text-right font-mono text-rose-700 pr-2">₹{{ n2(plReport.totalDirExp) }}</td>
                </tr>
                <tr class="font-bold text-white text-base" :class="plReport.grossProfit >= 0 ? 'bg-slate-800' : 'bg-red-700'">
                  <td class="py-3 pl-3">GROSS {{ plReport.grossProfit >= 0 ? 'PROFIT' : 'LOSS' }}</td>
                  <td class="py-3 text-right font-mono pr-3">₹{{ n2(Math.abs(plReport.grossProfit)) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Right Column: Indirect Expenses & Net Profit -->
        <div class="space-y-6">
          <div class="pp-card p-6 space-y-4">
            <h3 class="text-sm font-bold text-slate-500 uppercase tracking-wider border-b pb-2">Indirect Expenses</h3>
            <div class="max-h-80 overflow-y-auto">
              <table class="w-full text-sm">
                <tbody class="divide-y">
                  <tr v-for="r in plReport.indExp.filter(row => row.dr - row.cr > 0)" :key="r.account.id">
                    <td class="py-2 font-medium">{{ r.account.name }}</td>
                    <td class="py-2 text-right font-mono text-slate-700">₹{{ n2(r.dr - r.cr) }}</td>
                  </tr>
                  <tr v-if="plReport.indExp.filter(row => row.dr - row.cr > 0).length === 0">
                    <td colspan="2" class="py-4 text-center text-slate-400 text-xs italic">No indirect expense balances</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="flex justify-between font-bold border-t pt-3 text-slate-800">
              <span>Total Indirect Expenses</span>
              <span class="font-mono">₹{{ n2(plReport.totalIndExp) }}</span>
            </div>
          </div>

          <!-- Final Profit widget -->
          <div 
            class="rounded-2xl p-6 text-center text-white space-y-2 shadow-lg"
            :class="plReport.netProfit >= 0 ? 'bg-gradient-to-br from-emerald-600 to-teal-800' : 'bg-gradient-to-br from-rose-600 to-red-800'"
          >
            <div class="text-xs uppercase tracking-widest font-semibold opacity-75">
              {{ plReport.netProfit >= 0 ? 'NET PROFIT' : 'NET LOSS' }}
            </div>
            <div class="text-3xl font-extrabold font-mono">
              ₹ {{ n2(Math.abs(plReport.netProfit)) }}
            </div>
            <div class="text-[11px] opacity-70">
              Calculated dynamically up to date {{ reportAsOnDate }}
            </div>
          </div>
        </div>
      </div>

      <!-- Report Area: Balance Sheet -->
      <div v-if="activeReport === 'bs'" class="grid grid-cols-1 md:grid-cols-2 gap-6">
        <!-- Asset Column -->
        <div class="pp-card p-6 space-y-4">
          <h3 class="text-base font-bold text-slate-800 border-b pb-2">Assets</h3>
          <table class="w-full text-sm">
            <tbody>
              <tr class="font-bold text-xs text-accent bg-blue-50 py-1"><td colspan="2" class="py-1 pl-2">CURRENT ASSETS</td></tr>
              <tr v-for="r in bsReport.assets.filter(row => row.account.group === 'Current Assets' && bsReport.netDrBal(row) > 0)" :key="r.account.id" class="border-b">
                <td class="py-2 pl-3">{{ r.account.name }}</td>
                <td class="py-2 text-right font-mono">₹{{ n2(bsReport.netDrBal(r)) }}</td>
              </tr>
              <tr class="font-bold text-xs text-accent bg-blue-50 py-1"><td colspan="2" class="py-1 pl-2">FIXED ASSETS</td></tr>
              <tr v-for="r in bsReport.assets.filter(row => row.account.group === 'Fixed Assets' && bsReport.netDrBal(row) > 0)" :key="r.account.id" class="border-b">
                <td class="py-2 pl-3">{{ r.account.name }}</td>
                <td class="py-2 text-right font-mono">₹{{ n2(bsReport.netDrBal(r)) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="font-extrabold text-base bg-slate-800 text-white">
                <td class="py-3 pl-3 rounded-l-lg">TOTAL ASSETS</td>
                <td class="py-3 text-right font-mono pr-3 rounded-r-lg">₹{{ n2(bsReport.totalAssets) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <!-- Liabilities Column -->
        <div class="pp-card p-6 space-y-4">
          <h3 class="text-base font-bold text-slate-800 border-b pb-2">Liabilities &amp; Capital</h3>
          <table class="w-full text-sm">
            <tbody>
              <tr class="font-bold text-xs text-purple-800 bg-purple-50 py-1"><td colspan="2" class="py-1 pl-2">CAPITAL &amp; RESERVES</td></tr>
              <tr v-for="r in bsReport.capital.filter(row => bsReport.netCrBal(row) > 0)" :key="r.account.id" class="border-b">
                <td class="py-2 pl-3">{{ r.account.name }}</td>
                <td class="py-2 text-right font-mono">₹{{ n2(bsReport.netCrBal(r)) }}</td>
              </tr>
              <tr class="border-b">
                <td class="py-2 pl-3 font-semibold" :class="bsReport.netPL >= 0 ? 'text-emerald-700' : 'text-rose-700'">
                  {{ bsReport.netPL >= 0 ? 'Add: Current Net Profit' : 'Less: Current Net Loss' }}
                </td>
                <td class="py-2 text-right font-mono font-bold" :class="bsReport.netPL >= 0 ? 'text-emerald-700' : 'text-rose-700'">
                  ₹{{ n2(Math.abs(bsReport.netPL)) }}
                </td>
              </tr>
              <tr class="font-bold text-xs text-purple-800 bg-purple-50 py-1"><td colspan="2" class="py-1 pl-2">CURRENT LIABILITIES</td></tr>
              <tr v-for="r in bsReport.liab.filter(row => bsReport.netCrBal(row) > 0)" :key="r.account.id" class="border-b">
                <td class="py-2 pl-3">{{ r.account.name }}</td>
                <td class="py-2 text-right font-mono">₹{{ n2(bsReport.netCrBal(r)) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="font-extrabold text-base bg-slate-800 text-white">
                <td class="py-3 pl-3 rounded-l-lg">TOTAL CAPITAL &amp; LIAB</td>
                <td class="py-3 text-right font-mono pr-3 rounded-r-lg">₹{{ n2(bsReport.totalLiabCap) }}</td>
              </tr>
              <tr v-if="Math.abs(bsReport.totalAssets - bsReport.totalLiabCap) > 1" class="bg-red-50 text-red-600 font-bold text-xs text-center">
                <td colspan="2" class="py-2">
                  ⚠️ Ledger Out of Balance! Diff: ₹{{ n2(Math.abs(bsReport.totalAssets - bsReport.totalLiabCap)) }}. Check your entries.
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>

    <!-- TAB 2: LEDGER CARDS -->
    <div v-else-if="activeTab === 'debtors'" class="space-y-4">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Sundry Debtors (account)</div>
          <div class="text-xl font-bold font-mono text-slate-800">₹{{ n2(debtorGl.net) }}</div>
          <div class="text-[11px] text-slate-400">Ledger closing, including the opening balance</div>
        </div>
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Party ledger balance</div>
          <div class="text-xl font-bold font-mono text-slate-800">₹{{ n2(customerBooks.totals.balance) }}</div>
          <div class="text-[11px] text-slate-400">Closing balance of all customers</div>
        </div>
        <div class="pp-card p-4">
          <div class="text-xs text-slate-500">Actual (remaining on bills)</div>
          <div class="text-xl font-bold font-mono text-rose-700">₹{{ n2(billActualTotal) }}</div>
          <div class="text-[11px] text-slate-400">Bill − received − credit note</div>
        </div>
      </div>

      <div v-if="debtorGapLines.length" class="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
        <p class="font-bold">These three figures do not match</p>
        <p v-for="line in debtorGapLines" :key="line">{{ line }}</p>
      </div>
      <div v-else class="rounded border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
        Sundry Debtors, the party ledger balance, and the amount remaining on bills match.
      </div>

      <p class="text-xs text-slate-500">
        Bills ₹{{ n2(billMath.billed) }} − Received ₹{{ n2(billMath.received) }} − Credit notes ₹{{ n2(billMath.credits) }} = Remaining on bills ₹{{ n2(billActualTotal) }}.
        Party ledger outstanding (to collect) ₹{{ n2(customerBooks.totals.outstanding) }}.
      </p>

      <div class="pp-card p-6 overflow-x-auto">
        <h2 class="text-md font-semibold text-slate-800 border-b pb-3 mb-4">Customer ledger vs amount to collect</h2>
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50 text-xs uppercase text-slate-500">
              <th class="text-left p-3">Customer</th>
              <th class="text-right p-3">Ledger balance</th>
              <th class="text-right p-3">To collect</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in debtorClosings" :key="`${r.mode}:${r.partyId || r.partyName}`" class="border-b">
              <td class="p-3 font-medium">{{ r.partyName }}</td>
              <td class="p-3 text-right font-mono">₹{{ n2(r.balance) }}</td>
              <td class="p-3 text-right font-mono font-bold text-rose-700">₹{{ n2(r.outstanding) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="font-bold bg-slate-50">
              <td class="p-3">Total</td>
              <td class="p-3 text-right font-mono">₹{{ n2(customerBooks.totals.balance) }}</td>
              <td class="p-3 text-right font-mono text-rose-700">₹{{ n2(customerBooks.totals.outstanding) }}</td>
            </tr>
          </tfoot>
        </table>
        <p v-if="!debtorClosings.length" class="py-8 text-center text-slate-400">No customer balances</p>
      </div>
    </div>

    <div v-else-if="activeTab === 'partyLedger'" id="party-ledger-print" class="space-y-6">
      <div v-if="partyLedgerResult.warnings.length" class="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
        <p class="font-bold">No voucher — do not treat this amount as a credit</p>
        <p v-for="warning in partyLedgerWarningsShown" :key="warning">{{ warning }}</p>
        <p v-if="partyLedgerWarningsMore" class="font-semibold">and {{ partyLedgerWarningsMore }} more</p>
      </div>
      <div class="pp-card p-6 space-y-4 print:hidden">
        <div class="flex flex-col gap-2 border-b pb-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 class="text-md font-semibold text-slate-800">Party Ledger</h2>
            <p class="text-xs text-slate-500">Running balance for customer and vendor invoices and purchases, with pending and paid.</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <button class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="exportPartyLedgerCsv" :disabled="partyLedgerResult.rows.length === 0">
              Export CSV
            </button>
            <button class="pp-btn pp-btn-ghost !py-1.5 text-xs" @click="sharePartyLedgerWhatsApp" :disabled="partyLedgerResult.rows.length === 0">
              WhatsApp
            </button>
            <button class="pp-btn pp-btn-primary !py-1.5 text-xs" @click="printPartyLedger" :disabled="partyLedgerResult.rows.length === 0">
              Print
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-4">
          <div>
            <label class="pp-label">Mode</label>
            <select v-model="partyLedgerMode" class="pp-input" @change="partyLedgerPartyKey = ''">
              <option value="both">Customer + Vendor</option>
              <option value="customer">Customer</option>
              <option value="vendor">Vendor</option>
            </select>
          </div>
          <div class="md:col-span-2">
            <label class="pp-label">Party</label>
            <select v-model="partyLedgerPartyKey" class="pp-input">
              <option value="">All parties</option>
              <option v-for="option in partyLedgerOptionRows" :key="partyLedgerOptionKey(option)" :value="partyLedgerOptionKey(option)">
                {{ option.name }} · {{ option.roles.join('/') }}{{ option.source === 'document' ? ' · from bills' : '' }}
              </option>
            </select>
          </div>
          <label class="flex items-center gap-2 rounded-lg border bg-slate-50 px-3 py-2 text-sm">
            <input v-model="partyLedgerPendingOnly" type="checkbox" />
            <span>Pending only</span>
          </label>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-5">
          <div>
            <label class="pp-label">Month</label>
            <input v-model="partyLedgerMonth" type="month" class="pp-input" />
          </div>
          <div>
            <label class="pp-label">From</label>
            <input v-model="partyLedgerFromDate" type="date" class="pp-input" :disabled="!!partyLedgerMonth" />
          </div>
          <div>
            <label class="pp-label">To</label>
            <input v-model="partyLedgerToDate" type="date" class="pp-input" :disabled="!!partyLedgerMonth" />
          </div>
          <div>
            <label class="pp-label">Min Amount</label>
            <input v-model.number="partyLedgerMinAmount" type="number" min="0" class="pp-input" placeholder="0" />
          </div>
          <div>
            <label class="pp-label">Max Amount</label>
            <input v-model.number="partyLedgerMaxAmount" type="number" min="0" class="pp-input" placeholder="No limit" />
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-4">
          <div>
            <label class="pp-label">Min Outstanding</label>
            <input v-model.number="partyLedgerMinOutstanding" type="number" min="0" class="pp-input" placeholder="0" />
          </div>
          <div>
            <label class="pp-label">Max Outstanding</label>
            <input v-model.number="partyLedgerMaxOutstanding" type="number" min="0" class="pp-input" placeholder="No limit" />
          </div>
        </div>
      </div>

      <div class="pp-card p-6 space-y-4">
        <div class="flex flex-col gap-3 border-b pb-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 class="text-base font-bold text-slate-800">Party Ledger Statement</h3>
            <p class="text-xs text-slate-500">
              {{ selectedPartyLedgerOption?.name || 'All parties' }} ·
              {{ partyLedgerMonth || `${partyLedgerFromDate || 'Start'} to ${partyLedgerToDate || 'Today'}` }}
            </p>
          </div>
          <div class="grid grid-cols-2 gap-2 text-right text-xs sm:grid-cols-4">
            <div class="rounded-lg bg-blue-50 px-3 py-2">
              <div class="text-slate-500">Debit</div>
              <div class="font-bold text-blue-700">₹{{ n2(partyLedgerResult.totals.debit) }}</div>
            </div>
            <div class="rounded-lg bg-amber-50 px-3 py-2">
              <div class="text-slate-500">Credit</div>
              <div class="font-bold text-amber-700">₹{{ n2(partyLedgerResult.totals.credit) }}</div>
            </div>
            <div class="rounded-lg bg-slate-50 px-3 py-2">
              <div class="text-slate-500">Closing</div>
              <div class="font-bold text-slate-800">{{ moneyOrDash(partyLedgerResult.totals.balance) }}</div>
            </div>
            <div class="rounded-lg bg-rose-50 px-3 py-2">
              <div class="text-slate-500">Outstanding now</div>
              <div class="font-bold text-rose-700">₹{{ n2(partyLedgerResult.totals.outstanding) }}</div>
            </div>
          </div>
        </div>
        <p v-if="partyLedgerClosingNote" class="text-xs text-amber-800">{{ partyLedgerClosingNote }}</p>

        <div v-if="selectedPartyRecord" class="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3 print:hidden">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div class="text-sm font-semibold text-slate-800">On account</div>
              <p class="text-xs text-slate-500">A saved receipt reduces the balance immediately. Settlement is a report only and does not change the bill.</p>
            </div>
            <button type="button" class="pp-btn pp-btn-primary !py-1.5 text-xs" @click="showHisab = !showHisab">
              {{ showHisab ? 'Hide settlement' : 'Show settlement' }}
            </button>
          </div>
          <p v-if="partySettlement" class="text-sm font-semibold text-navy">{{ partySettlement.headline }}</p>
          <div class="grid grid-cols-1 gap-2 md:grid-cols-6">
            <div>
              <label class="pp-label">Date</label>
              <input v-model="onAcctDate" type="date" class="pp-input" />
            </div>
            <div>
              <label class="pp-label">Amount</label>
              <input v-model.number="onAcctAmount" type="number" min="0" class="pp-input" placeholder="0" />
            </div>
            <div>
              <label class="pp-label">Account</label>
              <select v-model="onAcctAccount" class="pp-input">
                <option value="Bank Account (Primary)">Bank</option>
                <option value="Cash in Hand">Cash</option>
              </select>
            </div>
            <div>
              <label class="pp-label">UTR</label>
              <input v-model="onAcctUtr" class="pp-input" placeholder="optional" />
            </div>
            <div>
              <label class="pp-label">Note</label>
              <input v-model="onAcctNote" class="pp-input" placeholder="optional" />
            </div>
            <div class="flex items-end">
              <button type="button" class="pp-btn pp-btn-primary w-full" :disabled="onAcctBusy" @click="saveOnAccount">
                {{ onAcctBusy ? 'Saving…' : (onAccountMode === 'customer' ? 'Save receipt' : 'Save payment') }}
              </button>
            </div>
          </div>
          <p class="text-[11px] text-slate-500">
            This is a {{ onAccountMode === 'customer' ? 'customer receipt' : 'vendor payment' }}.
            <span v-if="partyLedgerMode === 'both'"> Choose Customer or Vendor if the side is wrong.</span>
            Sundry Debtors and Creditors are updated by this amount.
          </p>
          <div v-if="partyOnAccountVouchers.length || partyOpenAdvances.length" class="space-y-1 text-xs">
            <div v-for="voucher in partyOnAccountVouchers" :key="voucher.id" class="flex items-center justify-between gap-2 rounded bg-white px-2 py-1">
              <span class="truncate">Receipt · {{ voucher.date.slice(0, 10) }} · {{ voucher.voucher_no }} · {{ voucher.narration }}</span>
              <button type="button" class="shrink-0 font-semibold text-rose-700" @click="removeOnAccount(voucher.id)">Remove</button>
            </div>
            <div v-for="adv in partyOpenAdvances" :key="adv.id" class="flex items-center justify-between gap-2 rounded bg-white px-2 py-1">
              <span class="truncate">Advance · {{ adv.date }} · ₹{{ n2(adv.remaining) }} · {{ adv.narration || 'open advance' }}</span>
              <button type="button" class="shrink-0 font-semibold text-rose-700" @click="removeAdvance(adv.id)">Remove</button>
            </div>
          </div>
          <div v-if="showHisab && partySettlement" class="overflow-x-auto rounded bg-white">
            <table class="w-full text-left text-xs">
              <thead class="bg-slate-100 text-slate-500">
                <tr>
                  <th class="p-2">Date</th>
                  <th class="p-2">Ref</th>
                  <th class="p-2 text-right">Amount</th>
                  <th class="p-2 text-right">Remaining</th>
                  <th class="p-2">Note</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="line in partySettlement.lines" :key="line.refNo + line.date" class="border-t">
                  <td class="p-2">{{ line.date }}</td>
                  <td class="p-2 font-mono">{{ line.refNo }}</td>
                  <td class="p-2 text-right">₹{{ n2(line.amount) }}</td>
                  <td class="p-2 text-right font-semibold">₹{{ n2(line.remaining) }}</td>
                  <td class="p-2 text-slate-500">
                    {{ line.kind === 'opening' ? 'Opening' : 'Bill' }}
                  </td>
                </tr>
                <tr v-if="!partySettlement.lines.length">
                  <td colspan="5" class="p-3 text-center text-slate-400">No opening balance or bills for this party.</td>
                </tr>
              </tbody>
            </table>
            <p v-if="partySettlement.advance > 0.01" class="p-2 text-xs text-emerald-800">Advance ₹{{ n2(partySettlement.advance) }} — receipts exceed the bills.</p>
          </div>
        </div>
        <p v-else-if="selectedPartyLedgerOption" class="text-xs text-amber-800 print:hidden">
          This name is only on a bill. Save it in Parties before creating an on-account receipt. Existing payments will stay as they are.
        </p>

        <div class="overflow-x-auto">
          <table class="w-full min-w-[1040px] text-left text-sm">
            <thead class="bg-slate-50 text-xs uppercase text-slate-500">
              <tr class="border-b">
                <th class="p-3">Date</th>
                <th class="p-3">Ref</th>
                <th class="p-3">Party</th>
                <th class="p-3">Type</th>
                <th class="p-3">Narration</th>
                <th class="p-3 text-right">Debit</th>
                <th class="p-3 text-right">Credit</th>
                <th class="p-3 text-right">Balance</th>
                <th class="p-3 text-right">Outstanding then</th>
                <th class="p-3 text-center">Status</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in partyLedgerResult.rows" :key="row.id" class="border-b hover:bg-slate-50">
                <td class="p-3 whitespace-nowrap">{{ row.date }}</td>
                <td class="p-3 font-mono">{{ row.refNo }}</td>
                <td class="p-3">
                  <div class="font-medium">{{ row.partyName }}</div>
                  <div class="text-[11px] uppercase text-slate-400">{{ row.mode }}</div>
                </td>
                <td class="p-3">{{ row.type }}</td>
                <td class="p-3 text-slate-600">{{ row.narration }}</td>
                <td class="p-3 text-right font-mono text-blue-700">{{ row.debit ? n2(row.debit) : '-' }}</td>
                <td class="p-3 text-right font-mono text-amber-700">{{ row.credit ? n2(row.credit) : '-' }}</td>
                <td class="p-3 text-right font-mono font-bold">{{ moneyOrDash(row.balance) }}</td>
                <td class="p-3 text-right font-mono text-rose-700">₹{{ n2(row.outstanding) }}</td>
                <td class="p-3 text-center">
                  <span class="pp-badge" :class="row.outstanding <= 0.01 ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'">
                    {{ row.payStatus }}
                  </span>
                  <button
                    v-if="row.docType === 'advance'"
                    type="button"
                    class="mt-1 block w-full text-[11px] font-semibold text-rose-700"
                    @click="removeAdvance(row.docId)"
                  >Remove</button>
                </td>
              </tr>
              <tr v-if="partyLedgerResult.rows.length === 0">
                <td colspan="10" class="p-8 text-center text-slate-400">No party ledger rows for selected filters.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'cashbook'" class="space-y-6">
      <div class="pp-card p-6 overflow-x-auto">
        <div class="mb-4 flex flex-col gap-3 border-b pb-3 sm:flex-row sm:items-end sm:justify-between">
          <h2 class="text-md font-semibold text-slate-800">Cash / Bank Book</h2>
          <div class="w-full sm:w-72">
            <label class="pp-label">Cash/Bank Account</label>
            <select v-model="selectedCashBookAccountId" class="pp-input">
              <option value="">All cash and bank accounts</option>
              <option v-for="account in cashBankAccounts" :key="account.id" :value="account.id">
                {{ account.code }} — {{ account.name }}
              </option>
            </select>
          </div>
        </div>
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b bg-slate-50 text-xs uppercase text-slate-500">
              <th class="p-3">Date</th><th class="p-3">Voucher</th><th class="p-3">Narration</th>
              <th class="text-right p-3">Dr</th><th class="text-right p-3">Cr</th><th class="text-right p-3">Balance</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in cashBookRows" :key="i" class="border-b">
              <td class="p-3">{{ r.date }}</td>
              <td class="p-3 font-mono">{{ r.voucher_no }}</td>
              <td class="p-3">{{ r.narration }}</td>
              <td class="p-3 text-right">{{ r.debit ? n2(r.debit) : '' }}</td>
              <td class="p-3 text-right">{{ r.credit ? n2(r.credit) : '' }}</td>
              <td class="p-3 text-right font-semibold">{{ n2(r.balance) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-else-if="activeTab === 'ledger'" class="space-y-6">
      <!-- Filter panel -->
      <div class="pp-card p-6 grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
        <div class="md:col-span-2">
          <label class="pp-label">Select Ledger Account</label>
          <select v-model="selectedLedgerAccountId" class="pp-input">
            <option value="">Select Ledger Account...</option>
            <option v-for="a in accountingStore.accounts" :key="a.id" :value="a.id">
              {{ a.code }} — {{ a.name }} ({{ a.group }})
            </option>
          </select>
        </div>
        <div>
          <label class="pp-label">From Date</label>
          <input type="date" v-model="ledgerFromDate" class="pp-input" />
        </div>
        <div>
          <label class="pp-label">To Date</label>
          <input type="date" v-model="ledgerToDate" class="pp-input" />
        </div>
      </div>

      <!-- Ledger transaction records -->
      <div v-if="ledgerCardDetails" class="pp-card p-6 space-y-4">
        <div class="flex items-center justify-between border-b pb-2 mb-4">
          <div>
            <h3 class="text-base font-bold text-slate-800">{{ ledgerCardDetails.account.name }} Account</h3>
            <span class="text-xs text-slate-500 font-mono">Code: {{ ledgerCardDetails.account.code }} | Normal: {{ ledgerCardDetails.account.normal }}</span>
          </div>
          <div class="text-right">
            <div class="text-xs text-slate-500">Closing Balance</div>
            <div class="text-lg font-bold font-mono text-accent">₹{{ n2(ledgerCardDetails.finalBalance) }}</div>
          </div>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b text-slate-500 font-semibold text-xs uppercase bg-slate-50">
                <th class="py-2 px-3 w-28">Date</th>
                <th class="py-2 px-3 w-32">Voucher No</th>
                <th class="py-2 px-3">Description / Narration</th>
                <th class="py-2 px-3 text-right w-28">Debit (₹)</th>
                <th class="py-2 px-3 text-right w-28">Credit (₹)</th>
                <th class="py-2 px-3 text-right w-32">Balance (₹)</th>
              </tr>
            </thead>
            <tbody class="divide-y text-sm">
              <tr 
                v-for="(row, idx) in ledgerCardDetails.rows" 
                :key="idx" 
                class="hover:bg-slate-50/50"
                :class="{ 'bg-slate-50/30 text-slate-500 italic': row.voucherNo === 'OPENING' }"
              >
                <td class="py-2 px-3 font-medium">{{ row.date || '-' }}</td>
                <td class="py-2 px-3 font-mono font-semibold">{{ row.voucherNo }}</td>
                <td class="py-2 px-3">{{ row.narration }}</td>
                <td class="py-2 px-3 text-right font-mono text-blue-600">
                  {{ row.debit > 0 ? n2(row.debit) : '-' }}
                </td>
                <td class="py-2 px-3 text-right font-mono text-amber-600">
                  {{ row.credit > 0 ? n2(row.credit) : '-' }}
                </td>
                <td class="py-2 px-3 text-right font-mono font-bold text-slate-800">
                  ₹{{ n2(row.balance) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div v-else class="text-center py-12 text-slate-400">
        Please select a ledger account to view details.
      </div>
    </div>

    <!-- TAB 3: VOUCHERS JOURNAL -->
    <div v-else-if="activeTab === 'vouchers'" class="space-y-6">
      <!-- Create buttons and filters -->
      <div class="pp-card p-6 space-y-4">
        <h3 class="text-sm font-bold text-slate-600 border-b pb-2 mb-2">Create New Manual Entry</h3>
        <div class="flex flex-wrap gap-2">
          <button @click="openNewVoucher('PV')" class="pp-btn pp-btn-ghost text-xs bg-red-50 text-red-700 hover:bg-red-100">
            💸 Payment Voucher (PV)
          </button>
          <button @click="openNewVoucher('RV')" class="pp-btn pp-btn-ghost text-xs bg-emerald-50 text-emerald-700 hover:bg-emerald-100">
            📥 Receipt Voucher (RV)
          </button>
          <button @click="openNewVoucher('CV')" class="pp-btn pp-btn-ghost text-xs bg-blue-50 text-blue-700 hover:bg-blue-100">
            🔄 Contra Voucher (CV)
          </button>
          <button @click="openNewVoucher('JV')" class="pp-btn pp-btn-ghost text-xs bg-amber-50 text-amber-700 hover:bg-amber-100">
            📝 Journal Voucher (JV)
          </button>
        </div>
      </div>

      <!-- Voucher Logs list -->
      <div class="pp-card p-6 space-y-4">
        <div class="flex items-center justify-between border-b pb-4">
          <h2 class="text-md font-semibold text-slate-800">Posted Voucher Entries</h2>
          <select v-model="voucherFilterType" class="pp-input w-48 text-xs">
            <option value="ALL">All Vouchers</option>
            <option value="SALE">Sales Vouchers</option>
            <option value="PURCHASE">Purchase Vouchers</option>
            <option value="PAYMENT">Payments (PV)</option>
            <option value="RECEIPT">Receipts (RV)</option>
            <option value="JOURNAL">Journal Entries (JV)</option>
            <option value="CONTRA">Contra Vouchers (CV)</option>
          </select>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b text-slate-500 font-semibold text-xs uppercase bg-slate-50">
                <th class="py-3 px-4">Date</th>
                <th class="py-3 px-4">Voucher No</th>
                <th class="py-3 px-4">Voucher Type</th>
                <th class="py-3 px-4">Narration / Description</th>
                <th class="py-3 px-4 text-right">Debit/Credit Sum</th>
                <th class="py-3 px-4 text-center">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y text-sm">
              <tr v-for="v in filteredVouchers" :key="v.id" class="group hover:bg-slate-50/50">
                <td class="py-3 px-4">{{ v.date }}</td>
                <td class="py-3 px-4 font-mono font-semibold">{{ v.voucher_no }}</td>
                <td class="py-3 px-4">
                  <span 
                    class="pp-badge text-[10px]"
                    :class="{
                      'bg-green-100 text-green-800': v.type === 'SALE',
                      'bg-rose-100 text-rose-800': v.type === 'PURCHASE',
                      'bg-blue-100 text-blue-800': v.type === 'PAYMENT',
                      'bg-emerald-100 text-emerald-800': v.type === 'RECEIPT',
                      'bg-amber-100 text-amber-800': v.type === 'JOURNAL',
                      'bg-indigo-100 text-indigo-800': v.type === 'CONTRA'
                    }"
                  >
                    {{ v.type }}
                  </span>
                </td>
                <td class="py-3 px-4 max-w-xs truncate" :title="v.narration">{{ v.narration }}</td>
                <td class="py-3 px-4 text-right font-mono font-medium">
                  ₹{{ n2(v.entries.reduce((sum, e) => sum + e.debit, 0)) }}
                </td>
                <td class="py-2 px-2 text-right">
                  <div class="flex justify-end gap-1">
                    <button type="button" class="pp-btn pp-btn-ghost !px-2 !py-0.5 text-xs" @click="viewVoucherDetail(v)">Details</button>
                    <button v-if="voucherHasDoc[v.id]" type="button" class="pp-btn pp-btn-ghost !px-2 !py-0.5 text-xs lg:opacity-0 lg:pointer-events-none lg:group-hover:opacity-100 lg:group-hover:pointer-events-auto" @click="openEntityDocument('voucher', v.id)">File</button>
                    <button v-if="voucherHasDoc[v.id]" type="button" class="pp-btn pp-btn-ghost !px-2 !py-0.5 text-xs lg:opacity-0 lg:pointer-events-none lg:group-hover:opacity-100 lg:group-hover:pointer-events-auto" @click="downloadEntityDocument('voucher', v.id)">Save</button>
                    <button v-if="voucherHasDoc[v.id]" type="button" class="pp-btn pp-btn-ghost !px-2 !py-0.5 text-xs lg:opacity-0 lg:pointer-events-none lg:group-hover:opacity-100 lg:group-hover:pointer-events-auto" @click="shareEntityDocumentWhatsApp('voucher', v.id)">WA</button>
                    <button
                      v-if="['PAYMENT', 'RECEIPT', 'JOURNAL', 'CONTRA'].includes(v.type)"
                      type="button"
                      class="pp-btn pp-btn-ghost !px-2 !py-0.5 text-xs text-rose-600 lg:opacity-0 lg:pointer-events-none lg:group-hover:opacity-100 lg:group-hover:pointer-events-auto"
                      @click="removeVoucher(v.id)"
                    >Delete</button>
                  </div>
                </td>
              </tr>
              <tr v-if="filteredVouchers.length === 0">
                <td colspan="6" class="py-8 text-center text-slate-400">
                  No vouchers posted matching filters.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- TAB 4: CHART OF ACCOUNTS -->
    <div v-else-if="activeTab === 'accounts'" class="space-y-6">
      <div class="pp-card p-6 space-y-4">
        <div class="flex items-center justify-between border-b pb-4">
          <h2 class="text-md font-semibold text-slate-800">Chart of Account Ledgers</h2>
          <button @click="openNewAccount()" class="pp-btn pp-btn-primary text-xs">
            ➕ Add Account Ledger
          </button>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b text-slate-500 font-semibold text-xs uppercase bg-slate-50">
                <th class="py-3 px-4 w-28">Acc Code</th>
                <th class="py-3 px-4">Account Name</th>
                <th class="py-3 px-4">Group Classification</th>
                <th class="py-3 px-4 text-center">Normal Bal</th>
                <th class="py-3 px-4 text-right">Dr Opening Balance</th>
                <th class="py-3 px-4 text-right">Cr Opening Balance</th>
                <th class="py-3 px-4 text-center">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y text-sm">
              <tr v-for="acc in accountingStore.accounts" :key="acc.id" class="hover:bg-slate-50/50">
                <td class="py-3 px-4 font-mono text-slate-500 font-bold">{{ acc.code }}</td>
                <td class="py-3 px-4 font-medium">{{ acc.name }}</td>
                <td class="py-3 px-4 text-slate-500 text-xs">{{ acc.group }}</td>
                <td class="py-3 px-4 text-center font-bold text-xs" :class="acc.normal === 'Dr' ? 'text-blue-600' : 'text-amber-600'">
                  {{ acc.normal }}
                </td>
                <td class="py-3 px-4 text-right font-mono text-slate-600">
                  {{ acc.open_bal_dr > 0 ? `₹${n2(acc.open_bal_dr)}` : '-' }}
                </td>
                <td class="py-3 px-4 text-right font-mono text-slate-600">
                  {{ acc.open_bal_cr > 0 ? `₹${n2(acc.open_bal_cr)}` : '-' }}
                </td>
                <td class="py-3 px-4 text-center">
                  <div class="flex justify-center gap-1">
                    <button @click="editAccount(acc)" class="pp-btn pp-btn-ghost px-2 py-0.5 text-xs">
                      ✏️ Edit
                    </button>
                    <button 
                      v-if="!acc.is_system"
                      @click="removeAccount(acc)" 
                      class="pp-btn pp-btn-ghost px-2 py-0.5 text-xs text-rose-600 hover:bg-rose-50"
                    >
                      🗑️ Del
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- MODAL 1: Account Add/Edit -->
    <PpModal :show="showAccountModal" :title="editingAccount ? 'Edit Account Details' : 'Create New Account Ledger'" @close="showAccountModal = false">
      <div class="space-y-4">
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="pp-label">Account Code *</label>
            <input v-model="accountForm.code" class="pp-input font-mono" placeholder="e.g. 5209" />
          </div>
          <div>
            <label class="pp-label">Normal Balance Direction</label>
            <select v-model="accountForm.normal" class="pp-input">
              <option value="Dr">Debit (Assets, Expenses)</option>
              <option value="Cr">Credit (Liabilities, Capital, Revenues)</option>
            </select>
          </div>
        </div>
        <div>
          <label class="pp-label">Account Name *</label>
          <input v-model="accountForm.name" class="pp-input" placeholder="e.g. Solar Energy Maintenance" />
        </div>
        <div>
          <label class="pp-label">Group Category</label>
          <select v-model="accountForm.group" class="pp-input">
            <option value="Current Assets">Current Assets</option>
            <option value="Fixed Assets">Fixed Assets</option>
            <option value="Current Liabilities">Current Liabilities</option>
            <option value="Capital & Reserves">Capital &amp; Reserves</option>
            <option value="Sales Income">Sales Income</option>
            <option value="Other Income">Other Income</option>
            <option value="Purchase Expense">Purchase Expense</option>
            <option value="Direct Expense">Direct Expense</option>
            <option value="Indirect Expense">Indirect Expense</option>
          </select>
        </div>
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="pp-label">Debit Opening Balance (₹)</label>
            <input type="number" v-model.number="accountForm.open_bal_dr" class="pp-input text-right font-mono" placeholder="0.00" />
          </div>
          <div>
            <label class="pp-label">Credit Opening Balance (₹)</label>
            <input type="number" v-model.number="accountForm.open_bal_cr" class="pp-input text-right font-mono" placeholder="0.00" />
          </div>
        </div>
        <div class="flex gap-2 justify-end border-t pt-4">
          <button @click="showAccountModal = false" class="pp-btn pp-btn-ghost">Cancel</button>
          <button @click="saveAccount()" class="pp-btn pp-btn-primary">Save Ledger Account</button>
        </div>
      </div>
    </PpModal>

    <!-- MODAL 2: Voucher Add (Payment, Receipt, Contra, Journal) -->
    <PpModal :show="showVoucherModal" :title="`Create ${voucherFormType} Voucher`" @close="showVoucherModal = false" max-width="max-w-3xl">
      <div class="space-y-4">
        <div class="border-2 border-dashed border-slate-300 rounded-lg p-3 bg-slate-50 text-center">
          <p class="text-xs font-semibold text-navy mb-2">🤖 AI Voucher Scan (PV / RV / JV photo)</p>
          <label class="pp-btn pp-btn-primary cursor-pointer inline-block !text-xs">
            {{ voucherScanLoading ? 'Scanning…' : 'Upload Voucher Image' }}
            <input type="file" accept="image/*" class="hidden" :disabled="voucherScanLoading" @change="onVoucherScanFile" />
          </label>
          <p v-if="voucherScanStatus" class="text-xs mt-2 text-slate-500">{{ voucherScanStatus }}</p>
          <p v-if="pendingVoucherScanFile" class="text-xs mt-2 text-emerald-700">
            📎 {{ pendingVoucherScanFile.name }} — compressed and archived to Supabase when posted
          </p>
        </div>
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="pp-label">Voucher Date</label>
            <input type="date" v-model="voucherForm.date" class="pp-input" />
          </div>
          <div v-if="voucherFormType !== 'JV'">
            <label class="pp-label">Amount (₹) *</label>
            <input type="number" v-model.number="voucherForm.amount" class="pp-input font-mono text-right" placeholder="0.00" />
          </div>
          <div v-else>
            <label class="pp-label">Voucher Amount (JV Sum)</label>
            <input :value="jvTotals.dr" readonly class="pp-input font-mono text-right bg-slate-50" />
          </div>
        </div>

        <!-- PV form configuration -->
        <div v-if="voucherFormType === 'PV'" class="space-y-4">
          <div>
            <label class="pp-label">Payee / Payee Name *</label>
            <input v-model="voucherForm.payeeName" class="pp-input" placeholder="e.g. Ramesh Plumber, Cash Withdrawal" />
          </div>
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="pp-label">Expense / Dr Account (Debit) *</label>
              <select v-model="voucherForm.debitAccId" class="pp-input">
                <option v-for="a in accountingStore.accounts" :key="a.id" :value="a.id">
                  {{ a.code }} — {{ a.name }}
                </option>
              </select>
            </div>
            <div>
              <label class="pp-label">Pay From Cash/Bank (Credit) *</label>
              <select v-model="voucherForm.creditAccId" class="pp-input">
                <option v-for="a in cashBankAccounts" :key="a.id" :value="a.id">
                  {{ a.code }} — {{ a.name }}
                </option>
              </select>
            </div>
          </div>
        </div>

        <!-- RV form configuration -->
        <div v-else-if="voucherFormType === 'RV'" class="space-y-4">
          <div>
            <label class="pp-label">Received From (Payer Name) *</label>
            <input v-model="voucherForm.payeeName" class="pp-input" placeholder="e.g. M/s XYZ Buyers" />
          </div>
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="pp-label">Receive Into Cash/Bank (Debit) *</label>
              <select v-model="voucherForm.debitAccId" class="pp-input">
                <option v-for="a in cashBankAccounts" :key="a.id" :value="a.id">
                  {{ a.code }} — {{ a.name }}
                </option>
              </select>
            </div>
            <div>
              <label class="pp-label">Income / Cr Account (Credit) *</label>
              <select v-model="voucherForm.creditAccId" class="pp-input">
                <option v-for="a in accountingStore.accounts" :key="a.id" :value="a.id">
                  {{ a.code }} — {{ a.name }}
                </option>
              </select>
            </div>
          </div>
        </div>

        <!-- CV form configuration -->
        <div v-else-if="voucherFormType === 'CV'" class="grid grid-cols-2 gap-4">
          <div>
            <label class="pp-label">Deposit Into (Debit) *</label>
            <select v-model="voucherForm.debitAccId" class="pp-input">
              <option v-for="a in cashBankAccounts" :key="a.id" :value="a.id">
                {{ a.code }} — {{ a.name }}
              </option>
            </select>
          </div>
          <div>
            <label class="pp-label">Withdraw From (Credit) *</label>
            <select v-model="voucherForm.creditAccId" class="pp-input">
              <option v-for="a in cashBankAccounts" :key="a.id" :value="a.id">
                {{ a.code }} — {{ a.name }}
              </option>
            </select>
          </div>
        </div>

        <!-- JV multi-line form configuration -->
        <div v-else-if="voucherFormType === 'JV'" class="space-y-3">
          <div class="overflow-x-auto max-h-60">
            <table class="w-full text-xs text-left">
              <thead>
                <tr class="bg-slate-50 font-semibold border-b">
                  <th class="py-2 px-1">Ledger Account</th>
                  <th class="py-2 px-1 text-right w-28">Debit Amt (Dr)</th>
                  <th class="py-2 px-1 text-right w-28">Credit Amt (Cr)</th>
                  <th class="py-2 px-1 w-8"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, idx) in voucherForm.entries" :key="idx">
                  <td class="py-1 px-1">
                    <select v-model="row.accountId" class="pp-input text-xs">
                      <option v-for="a in accountingStore.accounts" :key="a.id" :value="a.id">
                        {{ a.code }} — {{ a.name }}
                      </option>
                    </select>
                  </td>
                  <td class="py-1 px-1">
                    <input type="number" v-model.number="row.debit" class="pp-input text-xs text-right" placeholder="0.00" @input="row.credit = 0" />
                  </td>
                  <td class="py-1 px-1">
                    <input type="number" v-model.number="row.credit" class="pp-input text-xs text-right" placeholder="0.00" @input="row.debit = 0" />
                  </td>
                  <td class="py-1 px-1 text-center">
                    <button @click="removeJvRow(idx)" class="text-rose-500 font-bold hover:text-rose-700">✕</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <button @click="addJvRow()" class="pp-btn pp-btn-ghost text-xs w-full py-1">
            ➕ Add Journal Line Row
          </button>
          <div class="flex justify-between items-center text-xs font-bold bg-slate-100 p-2 rounded">
            <div>Debit Total: ₹{{ n2(jvTotals.dr) }}</div>
            <div>Credit Total: ₹{{ n2(jvTotals.cr) }}</div>
            <div :class="Math.abs(jvTotals.dr - jvTotals.cr) < 0.01 ? 'text-green-600' : 'text-rose-500'">
              {{ Math.abs(jvTotals.dr - jvTotals.cr) < 0.01 ? 'Balanced ✓' : `Out by ₹${n2(Math.abs(jvTotals.dr - jvTotals.cr))} ⚠️` }}
            </div>
          </div>
        </div>

        <div>
          <label class="pp-label">Narration / Internal Description *</label>
          <input v-model="voucherForm.narration" class="pp-input" placeholder="e.g. Conveyance allowance to driver" />
        </div>

        <div class="flex gap-2 justify-end border-t pt-4">
          <button @click="showVoucherModal = false" class="pp-btn pp-btn-ghost">Cancel</button>
          <button @click="saveVoucher" class="pp-btn pp-btn-primary">Post Voucher to Ledger</button>
        </div>
      </div>
    </PpModal>

    <!-- MODAL 3: Voucher View Details -->
    <PpModal :show="showVoucherDetailModal" title="Voucher Posting Details" @close="showVoucherDetailModal = false">
      <div v-if="selectedVoucher" class="space-y-4">
        <div class="border-b pb-3">
          <div class="text-lg font-bold font-mono">{{ selectedVoucher.voucher_no }}</div>
          <div class="text-xs text-slate-500 font-medium">Type: {{ selectedVoucher.type }} | Date: {{ selectedVoucher.date }}</div>
        </div>

        <div>
          <span class="text-xs font-bold text-slate-400 block uppercase">Narration Detail</span>
          <p class="text-sm font-medium text-slate-800 bg-slate-50 p-2 rounded border">{{ selectedVoucher.narration }}</p>
        </div>

        <div>
          <span class="text-xs font-bold text-slate-400 block uppercase mb-2">Ledger Postings</span>
          <table class="w-full text-xs text-left border border-slate-100">
            <thead>
              <tr class="bg-slate-50 font-bold border-b">
                <th class="py-2 px-3">Account Account</th>
                <th class="py-2 px-3 text-right">Debit (Dr)</th>
                <th class="py-2 px-3 text-right">Credit (Cr)</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(e, idx) in selectedVoucher.entries" :key="idx" class="border-b hover:bg-slate-50/50">
                <td class="py-2 px-3 font-semibold text-slate-700">
                  {{ getAccountLabel(e.accountId) }}
                </td>
                <td class="py-2 px-3 text-right font-mono font-bold text-blue-700">
                  {{ e.debit > 0 ? `₹${n2(e.debit)}` : '-' }}
                </td>
                <td class="py-2 px-3 text-right font-mono font-bold text-amber-700">
                  {{ e.credit > 0 ? `₹${n2(e.credit)}` : '-' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="flex gap-2 justify-end border-t pt-4">
          <button @click="showVoucherDetailModal = false" class="pp-btn pp-btn-ghost">Close</button>
        </div>
      </div>
    </PpModal>
  </div>
</template>
