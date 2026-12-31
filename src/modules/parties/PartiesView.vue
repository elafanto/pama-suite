<script setup lang="ts">
import { ref, computed, onMounted, reactive, watch } from 'vue'
import { RouterLink } from 'vue-router'
import PpModal from '@/components/PpModal.vue'
import SegmentedFieldInput from '@/components/SegmentedFieldInput.vue'
import { usePartyStore, type NewParty } from '@/stores/parties'
import { useInvoiceStore } from '@/stores/invoices'
import { isInvoiceActive } from '@/services/invoiceStatus'
import { hidesBillReceivable } from '@/services/invoiceDoc'
import type { Party, PartyRole } from '@/types/models'
import { validateGstinForForm, formatGstin } from '@/services/gst'
import { normalizePaymentDays } from '@/services/invoiceTerms'
import { fetchIfscDetails, findPartyBankDetails, isValidIfsc, toUpperTrim } from '@/services/partyLookup'
import type { PartyMergeField, PartyMergePreview } from '@/services/partyMerge'

const store = usePartyStore()
const invoiceStore = useInvoiceStore()
const search = ref('')
const roleFilter = ref<'all' | PartyRole>('all')
const partyMenuId = ref<string | null>(null)
const showModal = ref(false)
const editingId = ref<string | null>(null)
const deleteTarget = ref<Party | null>(null)
const deleteConfirmText = ref('')
const showMergeModal = ref(false)
const mergeWinnerId = ref('')
const mergeLoserId = ref('')
const mergePreview = ref<PartyMergePreview | null>(null)
const mergeBusy = ref(false)
const mergeFieldPicks = reactive<Record<string, string>>({})
const gstHint = ref('')
const gstHintOk = ref(true)
const ifscStatus = ref<'idle' | 'fetching' | 'success' | 'error'>('idle')
let ifscTimer: ReturnType<typeof setTimeout> | null = null

type UpperPartyField = 'name' | 'acname' | 'acno' | 'bank' | 'ifsc'

const blank = (): NewParty => ({
  name: '', roles: ['customer'], gst: '', phone: '', email: '', addr: '',
  city: '', pin: '', state: '', is_consumer: false, party_kind: 'firm',
  bank: '', acno: '', ifsc: '', acname: '',
  payment_days: null,
  opening_receivable: null,
  opening_payable: null,
  opening_date: '',
})
const form = reactive<NewParty>(blank())

const filtered = computed(() => {
  const q = search.value.toLowerCase().trim()
  return store.list.filter((p) => {
    if (roleFilter.value !== 'all' && !p.roles.includes(roleFilter.value)) return false
    if (!q) return true
    return p.name.toLowerCase().includes(q) || p.gst.toLowerCase().includes(q) || p.phone.includes(q)
  })
})
const deleteConfirmed = computed(() => {
  const target = deleteTarget.value
  return !!target && deleteConfirmText.value.trim() === target.name
})

function resetFormHints() {
  gstHint.value = ''
  gstHintOk.value = true
  ifscStatus.value = 'idle'
  if (ifscTimer) clearTimeout(ifscTimer)
}

function onUpperInput(field: UpperPartyField, e: Event) {
  const v = toUpperTrim((e.target as HTMLInputElement).value)
  form[field] = v
  if (field === 'ifsc') scheduleIfscLookup()
  if (field === 'acno' && toUpperTrim(form.ifsc).length === 11) scheduleIfscLookup()
}

function onGstChange(value: string) {
  form.gst = value
  applyGstValidation()
}

function applyGstValidation() {
  const result = validateGstinForForm(form.gst)
  gstHint.value = result.message
  gstHintOk.value = result.valid || !form.gst.trim()
  if (result.valid && result.stateCode) form.state = result.stateCode
}

function onGstBlur() {
  applyGstValidation()
}

function scheduleIfscLookup() {
  const code = toUpperTrim(form.ifsc)
  if (code.length < 11) {
    ifscStatus.value = 'idle'
    return
  }
  if (!isValidIfsc(code)) {
    ifscStatus.value = 'error'
    return
  }
  ifscStatus.value = 'fetching'
  if (ifscTimer) clearTimeout(ifscTimer)
  ifscTimer = setTimeout(() => void lookupIfscNow(), 400)
}

async function lookupIfscNow() {
  const code = toUpperTrim(form.ifsc)
  if (!isValidIfsc(code)) {
    ifscStatus.value = code.length >= 11 ? 'error' : 'idle'
    return
  }
  const saved = findPartyBankDetails(code, store.list, form.acno)
  if (saved) {
    form.bank = saved.bankLine
    ifscStatus.value = 'success'
    return
  }
  form.bank = ''
  ifscStatus.value = 'fetching'
  const details = await fetchIfscDetails(code, { acno: form.acno, parties: store.list })
  if (details) {
    form.bank = details.bankLine
    ifscStatus.value = 'success'
  } else {
    ifscStatus.value = 'error'
  }
}

function onIfscBlur() {
  void lookupIfscNow()
}

function openAdd() {
  editingId.value = null
  Object.assign(form, blank())
  resetFormHints()
  showModal.value = true
}
function openEdit(p: Party) {
  editingId.value = p.id
  Object.assign(form, {
    name: p.name, roles: [...p.roles], gst: p.gst, phone: p.phone, email: p.email,
    addr: p.addr, city: p.city, pin: p.pin, state: p.state, is_consumer: p.is_consumer,
    party_kind: p.party_kind === 'individual' ? 'individual' : 'firm',
    bank: p.bank, acno: p.acno, ifsc: p.ifsc, acname: p.acname,
    payment_days: p.payment_days == null ? null : Number(p.payment_days),
    opening_receivable: p.opening_receivable || null,
    opening_payable: p.opening_payable || null,
    opening_date: p.opening_date || '',
  })
  resetFormHints()
  if (form.gst.trim()) applyGstValidation()
  showModal.value = true
}
function toggleRole(r: PartyRole) {
  const i = form.roles.indexOf(r)
  if (i > -1) form.roles.splice(i, 1)
  else form.roles.push(r)
}
async function save() {
  if (!form.name.trim()) return alert('Name required')
  if (form.roles.length === 0) form.roles.push('customer')
  if (form.gst && !form.state) form.state = form.gst.slice(0, 2)
  const daysRaw = form.payment_days as number | string | null | undefined
  const days = daysRaw === '' || daysRaw == null ? null : Number(daysRaw)
  if (days != null && (!Number.isFinite(days) || days < 0)) {
    return alert('Payment days must be zero or a positive number.')
  }
  const moneyOrNull = (value: number | string | null | undefined) => {
    if (value === '' || value == null) return 0
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0
  }
  const payload = {
    ...form,
    gst: formatGstin(form.gst),
    payment_days: days == null ? null : Math.round(days),
    opening_receivable: moneyOrNull(form.opening_receivable),
    opening_payable: moneyOrNull(form.opening_payable),
    opening_date: form.opening_date || null,
  }
  if (editingId.value) await store.update(editingId.value, payload)
  else await store.add(payload)
  showModal.value = false
}
function openDelete(p: Party) {
  deleteTarget.value = p
  deleteConfirmText.value = ''
}
function closeDelete() {
  deleteTarget.value = null
  deleteConfirmText.value = ''
}
async function confirmDelete() {
  if (!deleteTarget.value || !deleteConfirmed.value) return
  await store.remove(deleteTarget.value.id)
  closeDelete()
}

async function openMerge(seed?: Party) {
  mergeWinnerId.value = seed?.id || store.list[0]?.id || ''
  mergeLoserId.value = ''
  mergePreview.value = null
  Object.keys(mergeFieldPicks).forEach((k) => delete mergeFieldPicks[k])
  showMergeModal.value = true
  if (mergeWinnerId.value) await refreshMergePreview()
}

function closeMerge() {
  showMergeModal.value = false
  mergePreview.value = null
  mergeBusy.value = false
}

async function refreshMergePreview() {
  mergePreview.value = null
  if (!mergeWinnerId.value || !mergeLoserId.value || mergeWinnerId.value === mergeLoserId.value) return
  try {
    mergePreview.value = await store.previewMerge(mergeWinnerId.value, mergeLoserId.value)
    for (const field of mergePreview.value.conflicts) {
      if (!mergeFieldPicks[field]) mergeFieldPicks[field] = mergeWinnerId.value
    }
  } catch (err: any) {
    alert(err?.message || 'Merge preview fail')
  }
}

async function confirmMerge() {
  if (!mergeWinnerId.value || !mergeLoserId.value) return
  const preview = mergePreview.value
  if (!preview) return alert('Select both parties first.')
  if (preview.conflicts.includes('gst') && !mergeFieldPicks.gst) {
    return alert('GST conflict. Choose the GSTIN from the party to keep or the party to merge.')
  }
  const ok = confirm(
    `Merge “${preview.loser.name}” → “${preview.winner.name}”?\n\n`
    + `${preview.invoices} invoices, ${preview.purchases} purchases, ${preview.jobs} jobs will be updated.\n`
    + `“${preview.loser.name}” will be moved to the Recycle Bin.`,
  )
  if (!ok) return
  mergeBusy.value = true
  try {
    const result = await store.merge(mergeWinnerId.value, mergeLoserId.value, { ...mergeFieldPicks })
    closeMerge()
    alert(`Merge done — ${result.rewritten} records updated.`)
  } catch (err: any) {
    alert(err?.message || 'Merge fail')
  } finally {
    mergeBusy.value = false
  }
}

function conflictLabel(field: PartyMergeField) {
  return field.replace(/_/g, ' ').toUpperCase()
}

function partyMissingDueDays(p: Party) {
  return normalizePaymentDays(p.payment_days) == null
}

function n2(n: number) {
  return (n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
}

function partyOutstanding(p: Party) {
  const name = p.name.trim().toLowerCase()
  let sum = 0
  for (const inv of invoiceStore.list) {
    if (!isInvoiceActive(inv) || hidesBillReceivable(inv)) continue
    const same = inv.party_id === p.id || inv.party_name.trim().toLowerCase() === name
    if (!same) continue
    sum += Math.max(0, (inv.grand_total || 0) - (inv.amt_paid || 0))
  }
  return Math.round(sum * 100) / 100
}

watch([mergeWinnerId, mergeLoserId], () => { void refreshMergePreview() })

onMounted(async () => {
  await Promise.all([store.load(), invoiceStore.load()])
})
</script>

<template>
  <div class="p-6 max-w-6xl mx-auto">
    <header class="flex items-center justify-between gap-3 mb-5 flex-wrap">
      <div>
        <h1 class="text-2xl font-bold text-navy">Parties</h1>
        <p class="text-sm text-slate-500">Customers, vendors &amp; beneficiaries — one list</p>
      </div>
      <div class="flex w-full flex-wrap gap-2 sm:w-auto">
        <RouterLink to="/recycle-bin" class="pp-btn pp-btn-ghost flex-1 justify-center sm:flex-none">
          Recycle Bin
        </RouterLink>
        <button class="pp-btn pp-btn-ghost flex-1 sm:flex-none" @click="openMerge()">Merge Parties</button>
        <button class="pp-btn pp-btn-primary flex-1 sm:flex-none" @click="openAdd">+ Add Party</button>
      </div>
    </header>

    <div class="flex gap-2 mb-4 flex-wrap">
      <input v-model="search" class="pp-input max-w-xs" placeholder="Search name / GST / phone…" />
      <select v-model="roleFilter" class="pp-input max-w-[160px]">
        <option value="all">All roles</option>
        <option value="customer">Customers</option>
        <option value="vendor">Vendors</option>
      </select>
      <span class="ml-auto self-center text-sm text-slate-400">{{ filtered.length }} parties</span>
    </div>

    <p v-if="filtered.some(partyMissingDueDays)" class="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      {{ filtered.filter(partyMissingDueDays).length }} parties have no due days. Their bill terms will use 7 days. Edit the party and enter the correct number of days.
    </p>

    <div v-if="filtered.length === 0" class="pp-card p-10 text-center text-slate-400">
      No parties yet. Click “Add Party”.
    </div>
    <div v-else class="grid gap-2">
      <article
        v-for="p in filtered"
        :key="p.id"
        class="pp-card p-2 text-sm"
        @mouseenter="partyMenuId = p.id"
        @mouseleave="partyMenuId = null"
      >
        <div class="flex items-center gap-2">
          <div class="min-w-0 flex-1">
            <div class="truncate font-bold text-navy">{{ p.name }}</div>
            <div class="truncate text-[11px]" :class="!p.is_consumer && !formatGstin(p.gst) ? 'text-rose-700 font-semibold' : 'text-slate-500'">
              {{ p.is_consumer ? 'Consumer' : (formatGstin(p.gst) || 'GSTIN missing') }}
              <span v-if="p.state"> · {{ p.state }}</span>
              <span v-if="partyMissingDueDays(p)" class="text-rose-700 font-semibold"> · No due days</span>
            </div>
          </div>
          <div class="shrink-0 text-right text-xs font-semibold" :class="partyOutstanding(p) > 0.01 ? 'text-rose-700' : 'text-emerald-700'">
            {{ partyOutstanding(p) > 0.01 ? `₹${n2(partyOutstanding(p))}` : '—' }}
          </div>
          <RouterLink class="pp-btn pp-btn-primary !py-1 !px-2 !text-xs shrink-0" :to="{ path: '/billing', query: { tab: 'history', party: p.name } }" @click.stop>Bills</RouterLink>
          <RouterLink class="pp-btn pp-btn-ghost !py-1 !px-2 !text-xs shrink-0" :to="{ path: '/accounting', query: { tab: 'partyLedger', partyId: p.id } }" @click.stop>Ledger</RouterLink>
          <button type="button" class="pp-btn pp-btn-ghost !py-1 !px-2 !text-xs lg:hidden shrink-0" @click="partyMenuId = partyMenuId === p.id ? null : p.id">⋯</button>
        </div>
        <div class="hist-fold" :class="{ open: partyMenuId === p.id }">
          <div>
            <div class="flex gap-1 pt-1">
              <button class="pp-btn pp-btn-ghost !py-0.5 !px-2 !text-xs" @click="openEdit(p)">Edit</button>
              <button class="pp-btn pp-btn-ghost !py-0.5 !px-2 !text-xs" @click="openMerge(p)">Merge</button>
              <button class="pp-btn pp-btn-danger !py-0.5 !px-2 !text-xs" @click="openDelete(p)">Delete</button>
            </div>
          </div>
        </div>
      </article>
    </div>

    <PpModal
      v-if="showModal"
      :title="editingId ? 'Edit Party' : 'Add Party'"
      @close="showModal = false"
    >
      <div class="space-y-3">
        <div>
          <label class="pp-label">Name *</label>
          <input
            :value="form.name"
            class="pp-input uppercase"
            placeholder="M/s ABC Traders"
            @input="onUpperInput('name', $event)"
          />
          <p class="text-[11px] text-slate-500 mt-1">Firm names use the M/S prefix. Individual names stay plain.</p>
        </div>
        <div>
          <label class="pp-label">Customer type</label>
          <select v-model="form.party_kind" class="pp-input">
            <option value="firm">Firm (M/S)</option>
            <option value="individual">Individual (no M/S)</option>
          </select>
        </div>
        <div>
          <label class="pp-label">Roles</label>
          <div class="flex gap-2">
            <button type="button" @click="toggleRole('customer')"
              :class="['pp-btn !py-1.5', form.roles.includes('customer') ? 'pp-btn-primary' : 'pp-btn-ghost']">Customer</button>
            <button type="button" @click="toggleRole('vendor')"
              :class="['pp-btn !py-1.5', form.roles.includes('vendor') ? 'pp-btn-primary' : 'pp-btn-ghost']">Vendor</button>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="pp-label">GST</label>
            <SegmentedFieldInput
              :model-value="form.gst"
              preset="gstin"
              aria-label="GSTIN"
              @update:model-value="onGstChange"
              @blur="onGstBlur"
            />
            <p
              v-if="gstHint"
              class="text-xs mt-1"
              :class="gstHintOk ? 'text-slate-500' : 'text-amber-700'"
            >
              {{ gstHint }}
            </p>
          </div>
          <div>
            <label class="pp-label">Phone</label>
            <SegmentedFieldInput
              v-model="form.phone"
              preset="mobile"
              aria-label="Mobile number"
            />
          </div>
        </div>
        <div><label class="pp-label">Address</label><input v-model="form.addr" class="pp-input" /></div>
        <div class="grid grid-cols-3 gap-3">
          <div><label class="pp-label">City</label><input v-model="form.city" class="pp-input" /></div>
          <div><label class="pp-label">PIN</label><input v-model="form.pin" class="pp-input" /></div>
          <div><label class="pp-label">State code</label><input v-model="form.state" class="pp-input" placeholder="05" /></div>
        </div>
        <div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <label class="pp-label">Payment is due within (days)</label>
          <div class="flex items-center gap-2 flex-wrap">
            <input
              v-model.number="form.payment_days"
              type="number"
              min="0"
              step="1"
              class="pp-input !w-28"
              placeholder="e.g. 7"
            />
            <span class="text-sm text-slate-600">days from invoice date</span>
          </div>
          <p class="text-xs text-slate-500 mt-1">
            This number is used on bill terms. If left blank, bills use 7 days and an alert is shown.
          </p>
        </div>
        <div class="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
          <div class="pp-label">Opening balance — enter once</div>
          <p class="text-xs text-slate-500">Balance from before bills in this app. Later payments will cover it. Saved bills will not change.</p>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label class="pp-label">Customer owes us</label>
              <input v-model.number="form.opening_receivable" type="number" min="0" class="pp-input" placeholder="0" />
            </div>
            <div>
              <label class="pp-label">We owe the vendor</label>
              <input v-model.number="form.opening_payable" type="number" min="0" class="pp-input" placeholder="0" />
            </div>
            <div>
              <label class="pp-label">Opening date</label>
              <input v-model="form.opening_date" type="date" class="pp-input" />
            </div>
          </div>
        </div>

        <div class="border-t border-slate-200 pt-3">
          <div class="pp-label-account !mb-2">Bank details (for RTGS/NEFT)</div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="pp-label-account">A/c Name</label>
              <input :value="form.acname" class="pp-input-account uppercase" @input="onUpperInput('acname', $event)" />
            </div>
            <div>
              <label class="pp-label-account">A/c No.</label>
              <input :value="form.acno" class="pp-input-account uppercase" @input="onUpperInput('acno', $event)" />
            </div>
            <div>
              <label class="pp-label-account">IFSC</label>
              <div class="relative">
                <input
                  :value="form.ifsc"
                  class="pp-input-account uppercase pr-8"
                  placeholder="HDFC0001234"
                  maxlength="11"
                  @input="onUpperInput('ifsc', $event)"
                  @blur="onIfscBlur"
                />
                <span
                  v-if="ifscStatus !== 'idle'"
                  class="absolute right-2 top-1/2 -translate-y-1/2 text-sm"
                  :class="{
                    'text-slate-400': ifscStatus === 'fetching',
                    'text-green-600': ifscStatus === 'success',
                    'text-rose-500': ifscStatus === 'error',
                  }"
                >
                  {{ ifscStatus === 'fetching' ? '⏳' : ifscStatus === 'success' ? '✓' : '✗' }}
                </span>
              </div>
            </div>
            <div>
              <label class="pp-label-account">Bank &amp; Branch</label>
              <input :value="form.bank" class="pp-input-account uppercase" @input="onUpperInput('bank', $event)" />
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button class="pp-btn pp-btn-ghost" @click="showModal = false">Cancel</button>
          <button class="pp-btn pp-btn-primary" @click="save">Save</button>
        </div>
      </div>
    </PpModal>

    <PpModal
      v-if="deleteTarget"
      title="Delete Party?"
      @close="closeDelete"
    >
      <div class="space-y-4">
        <div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <p class="font-semibold">This will move the party to Recycle Bin, not permanently delete it.</p>
          <p class="mt-1">Party can be restored later from Recycle Bin. Type the exact party name to confirm.</p>
          <RouterLink to="/recycle-bin" class="mt-2 inline-flex font-semibold text-red-800 underline" @click="closeDelete">
            Open Recycle Bin
          </RouterLink>
        </div>

        <div>
          <label class="pp-label">Type party name: <span class="font-semibold">{{ deleteTarget.name }}</span></label>
          <input
            v-model="deleteConfirmText"
            class="pp-input"
            autocomplete="off"
            :placeholder="deleteTarget.name"
          />
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button class="pp-btn pp-btn-ghost" @click="closeDelete">Cancel</button>
          <button class="pp-btn pp-btn-danger" :disabled="!deleteConfirmed" :class="{ 'opacity-50': !deleteConfirmed }" @click="confirmDelete">
            Move to Recycle Bin
          </button>
        </div>
      </div>
    </PpModal>

    <PpModal
      :show="showMergeModal"
      title="Merge Parties"
      @close="closeMerge"
    >
      <div class="space-y-4">
        <p class="text-sm text-slate-600">
          All bills and jobs on the party being merged will move to the party you keep. The merged party is moved to the Recycle Bin.
        </p>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="pp-label">Keep (Winner) *</label>
            <select v-model="mergeWinnerId" class="pp-input">
              <option value="">Select…</option>
              <option v-for="p in store.list" :key="p.id" :value="p.id" :disabled="p.id === mergeLoserId">{{ p.name }}</option>
            </select>
          </div>
          <div>
            <label class="pp-label">Merge away (Loser) *</label>
            <select v-model="mergeLoserId" class="pp-input">
              <option value="">Select…</option>
              <option v-for="p in store.list" :key="p.id" :value="p.id" :disabled="p.id === mergeWinnerId">{{ p.name }}</option>
            </select>
          </div>
        </div>

        <div v-if="mergePreview" class="rounded-lg border bg-slate-50 p-3 text-sm space-y-1">
          <div class="font-semibold text-navy">Will rewrite</div>
          <div class="grid grid-cols-2 gap-x-4 gap-y-1 text-slate-600">
            <span>Invoices</span><span class="font-mono text-right">{{ mergePreview.invoices }}</span>
            <span>Purchases</span><span class="font-mono text-right">{{ mergePreview.purchases }}</span>
            <span>Jobs</span><span class="font-mono text-right">{{ mergePreview.jobs }}</span>
            <span>Reels / Lots / Assets</span>
            <span class="font-mono text-right">{{ mergePreview.reels + mergePreview.consumableLots + mergePreview.capitalAssets }}</span>
            <span>Recipes</span><span class="font-mono text-right">{{ mergePreview.recipes }}</span>
          </div>
        </div>

        <div v-if="mergePreview?.conflicts.length" class="space-y-2">
          <div class="text-sm font-semibold text-amber-800">Field conflicts — choose Keep value</div>
          <div v-for="field in mergePreview.conflicts" :key="field" class="grid grid-cols-1 sm:grid-cols-[8rem_1fr] gap-2 items-center text-sm">
            <span class="text-slate-500 uppercase text-xs">{{ conflictLabel(field) }}</span>
            <select v-model="mergeFieldPicks[field]" class="pp-input !py-1">
              <option :value="mergePreview.winner.id">Keep: {{ String((mergePreview.winner as any)[field] || '—') }}</option>
              <option :value="mergePreview.loser.id">Merge: {{ String((mergePreview.loser as any)[field] || '—') }}</option>
            </select>
          </div>
        </div>

        <div class="flex justify-end gap-2 border-t pt-3">
          <button type="button" class="pp-btn pp-btn-ghost" :disabled="mergeBusy" @click="closeMerge">Cancel</button>
          <button
            type="button"
            class="pp-btn pp-btn-primary"
            :disabled="mergeBusy || !mergePreview"
            :class="{ 'opacity-50': mergeBusy || !mergePreview }"
            @click="confirmMerge"
          >
            {{ mergeBusy ? 'Merging…' : 'Confirm Merge' }}
          </button>
        </div>
      </div>
    </PpModal>
  </div>
</template>

<style>
.hist-fold {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 180ms ease;
}
.hist-fold.open { grid-template-rows: 1fr; }
.hist-fold > div { overflow: hidden; }
</style>
