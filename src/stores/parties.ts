import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { db } from '@/data/db'
import { createRepo } from '@/data/repo'
import { useFirmStore } from './firm'
import { logActivity } from '@/services/activityLog'
import { formatGstin } from '@/services/gst'
import { notifyLocalDirty } from '@/services/localDirty'
import { normalizePartyName, partyDisplayName, withMsPrefix } from '@/services/partyPaymentAllocation'
import { mergeParties, previewPartyMerge, type PartyMergeFieldPicks } from '@/services/partyMerge'
import { nowISO } from '@/data/util'
import type { Party, PartyRole } from '@/types/models'

const repo = createRepo<Party>(db.parties)
const migratedFirmIds = new Set<string>()

function nameNeedsMs(name: string | null | undefined) {
  const current = String(name || '').trim().replace(/\s+/g, ' ')
  if (!current) return false
  return withMsPrefix(current) !== current
}

async function stamp<T extends { updated_at: string; _dirty?: boolean }>(table: { put: (row: T) => Promise<unknown> }, row: T) {
  await table.put({ ...row, updated_at: nowISO(), _dirty: true })
}

/** One-time per firm: prefix party master and the name copies stored on bills. */
async function applyMsPrefix(firmId: string) {
  let changed = 0

  const parties = await db.parties.where('firm_id').equals(firmId).toArray()
  for (const party of parties) {
    if (party.party_kind === 'individual') {
      const next = partyDisplayName(party.name, 'individual')
      const current = String(party.name || '').trim().replace(/\s+/g, ' ')
      if (!next || next === current) continue
      await stamp(db.parties, { ...party, name: next })
      changed += 1
      continue
    }
    if (!nameNeedsMs(party.name)) continue
    await stamp(db.parties, { ...party, name: withMsPrefix(party.name) })
    changed += 1
  }

  const invoices = await db.invoices.where('firm_id').equals(firmId).toArray()
  for (const inv of invoices) {
    const party = (inv.party_id && parties.find((p) => p.id === inv.party_id))
      || parties.find((p) => normalizePartyName(p.name) === normalizePartyName(inv.party_name))
    const kind = party?.party_kind === 'individual' ? 'individual' : 'firm'
    const partyName = partyDisplayName(inv.party_name, kind)
    const snap = inv.party_snapshot
    const snapName = snap?.name ? partyDisplayName(snap.name, kind) : snap?.name
    const snapChanged = !!snap && snapName !== snap.name
    if (partyName === inv.party_name && !snapChanged) continue
    await stamp(db.invoices, {
      ...inv,
      party_name: partyName,
      party_snapshot: snapChanged && snap ? { ...snap, name: snapName } : snap,
    })
    changed += 1
  }

  const purchases = await db.purchases.where('firm_id').equals(firmId).toArray()
  for (const pur of purchases) {
    const party = (pur.supplier_id && parties.find((p) => p.id === pur.supplier_id))
      || parties.find((p) => normalizePartyName(p.name) === normalizePartyName(pur.supplier_name))
    const next = partyDisplayName(pur.supplier_name, party?.party_kind === 'individual' ? 'individual' : 'firm')
    if (!next || next === pur.supplier_name) continue
    await stamp(db.purchases, { ...pur, supplier_name: next })
    changed += 1
  }

  const jobs = await db.production_jobs.where('firm_id').equals(firmId).toArray()
  for (const job of jobs) {
    if (!nameNeedsMs(job.customer_name)) continue
    await stamp(db.production_jobs, { ...job, customer_name: withMsPrefix(job.customer_name) })
    changed += 1
  }

  const recipes = await db.recipes.where('firm_id').equals(firmId).toArray()
  for (const recipe of recipes) {
    if (!nameNeedsMs(recipe.customer_name)) continue
    await stamp(db.recipes, { ...recipe, customer_name: withMsPrefix(recipe.customer_name) })
    changed += 1
  }

  const advances = await db.party_advances.where('firm_id').equals(firmId).toArray()
  for (const adv of advances) {
    if (!nameNeedsMs(adv.party_name)) continue
    await stamp(db.party_advances, { ...adv, party_name: withMsPrefix(adv.party_name) })
    changed += 1
  }

  const attachments = await db.document_attachments.where('firm_id').equals(firmId).toArray()
  for (const att of attachments) {
    if (!nameNeedsMs(att.party_name)) continue
    await stamp(db.document_attachments, { ...att, party_name: withMsPrefix(att.party_name || '') })
    changed += 1
  }

  const reels = await db.reel_stocks.where('firm_id').equals(firmId).toArray()
  for (const reel of reels) {
    if (!nameNeedsMs(reel.supplier_name)) continue
    await stamp(db.reel_stocks, { ...reel, supplier_name: withMsPrefix(reel.supplier_name) })
    changed += 1
  }

  const lots = await db.consumable_lots.where('firm_id').equals(firmId).toArray()
  for (const lot of lots) {
    if (!nameNeedsMs(lot.supplier_name)) continue
    await stamp(db.consumable_lots, { ...lot, supplier_name: withMsPrefix(lot.supplier_name || '') })
    changed += 1
  }

  const assets = await db.capital_assets.where('firm_id').equals(firmId).toArray()
  for (const asset of assets) {
    if (!nameNeedsMs(asset.supplier_name)) continue
    await stamp(db.capital_assets, { ...asset, supplier_name: withMsPrefix(asset.supplier_name) })
    changed += 1
  }

  if (changed) notifyLocalDirty()
}

async function rewriteLinkedNames(beforeName: string, party: Party) {
  const keys = new Set(
    [normalizePartyName(beforeName), normalizePartyName(party.name)].filter(Boolean),
  )
  const invoices = await db.invoices.where('firm_id').equals(party.firm_id).toArray()
  for (const inv of invoices) {
    if (inv.party_id && inv.party_id !== party.id) continue
    const linked = inv.party_id === party.id || keys.has(normalizePartyName(inv.party_name))
    if (!linked) continue
    const snap = inv.party_snapshot
    const nextSnap = snap && snap.name !== party.name ? { ...snap, name: party.name } : snap
    if (inv.party_name === party.name && nextSnap === snap) continue
    await stamp(db.invoices, {
      ...inv,
      party_name: party.name,
      party_snapshot: nextSnap,
    })
  }
  const purchases = await db.purchases.where('firm_id').equals(party.firm_id).toArray()
  for (const pur of purchases) {
    if (pur.supplier_id && pur.supplier_id !== party.id) continue
    const linked = pur.supplier_id === party.id || keys.has(normalizePartyName(pur.supplier_name))
    if (!linked || pur.supplier_name === party.name) continue
    await stamp(db.purchases, { ...pur, supplier_name: party.name })
  }
}

export type NewParty = Omit<Party, 'id' | 'firm_id' | 'created_at' | 'updated_at' | 'is_deleted' | '_dirty'>

export const usePartyStore = defineStore('parties', () => {
  const list = ref<Party[]>([])
  const loaded = ref(false)

  const customers = computed(() => list.value.filter((p) => p.roles.includes('customer')))
  const vendors   = computed(() => list.value.filter((p) => p.roles.includes('vendor')))

  async function load() {
    const firm = useFirmStore()
    const firmId = firm.activeFirmId
    if (firmId && !migratedFirmIds.has(firmId)) {
      migratedFirmIds.add(firmId)
      try {
        await applyMsPrefix(firmId)
      } catch (err) {
        migratedFirmIds.delete(firmId)
        console.warn('M/S party prefix skipped:', err)
      }
    }
    list.value = await repo.all(firmId)
    loaded.value = true
  }

  async function add(data: NewParty): Promise<Party> {
    const firm = useFirmStore()
    const rec = await repo.create({
      ...data,
      name: partyDisplayName(data.name, data.party_kind),
      gst: formatGstin(data.gst),
      firm_id: firm.activeFirmId,
    } as any)
    await logActivity(firm.activeFirmId, 'create', 'party', rec.id, `Party ${rec.name} added`)
    await load()
    return rec
  }

  async function update(id: string, patch: Partial<Party>) {
    const existing = await repo.get(id)
    const normalized: Partial<Party> = { ...patch }
    if (normalized.gst !== undefined) normalized.gst = formatGstin(normalized.gst)
    if (typeof normalized.name === 'string' || normalized.party_kind) {
      const kind = normalized.party_kind ?? existing?.party_kind
      const rawName = typeof normalized.name === 'string' ? normalized.name : existing?.name
      normalized.name = partyDisplayName(rawName, kind)
    }
    const rec = await repo.update(id, normalized)
    if (rec && existing && (existing.name !== rec.name || existing.party_kind !== rec.party_kind)) {
      await rewriteLinkedNames(existing.name, rec)
    }
    if (rec) await logActivity(rec.firm_id, 'update', 'party', rec.id, `Party ${rec.name} updated`)
    await load()
  }

  async function remove(id: string) {
    const existing = await repo.get(id)
    await repo.remove(id)
    if (existing) {
      await logActivity(existing.firm_id, 'delete', 'party', id, `Party ${existing.name} moved to Recycle Bin`, {
        name: existing.name,
      })
    }
    await load()
  }

  async function restore(id: string) {
    const rec = await repo.restore(id)
    if (rec) {
      await logActivity(rec.firm_id, 'restore', 'party', id, `Party ${rec.name} restored from Recycle Bin`, {
        name: rec.name,
      })
    }
    await load()
  }

  /** Find or create a party by name+gst, optionally ensuring a role. Used by
   *  billing/purchases so a customer or vendor is auto-created once. */
  async function ensure(name: string, role: PartyRole, extra: Partial<Party> = {}): Promise<Party> {
    const key = normalizePartyName(name)
    const gst = (extra.gst || '').trim().toUpperCase()
    let match = list.value.find(
      (p) => (gst && p.gst.toUpperCase() === gst) || normalizePartyName(p.name) === key,
    )
    if (match) {
      if (!match.roles.includes(role)) {
        await update(match.id, { roles: [...match.roles, role] })
        match = list.value.find((p) => p.id === match!.id)!
      }
      return match
    }
    return add({
      name: partyDisplayName(name, extra.party_kind), roles: [role], gst, phone: '', email: '', addr: '',
      city: '', pin: '', state: gst.slice(0, 2), is_consumer: false,
      bank: '', acno: '', ifsc: '', acname: '', ...extra,
    })
  }

  async function merge(winnerId: string, loserId: string, fieldPicks?: PartyMergeFieldPicks) {
    const result = await mergeParties(winnerId, loserId, fieldPicks)
    const winner = await repo.get(winnerId)
    await logActivity(
      winner?.firm_id || useFirmStore().activeFirmId,
      'update',
      'party',
      winnerId,
      `Merged party into ${winner?.name || winnerId} (${result.rewritten} records)`,
      { loserId, rewritten: result.rewritten },
    )
    await load()
    return result
  }

  return {
    list,
    loaded,
    customers,
    vendors,
    load,
    add,
    update,
    remove,
    restore,
    ensure,
    merge,
    previewMerge: previewPartyMerge,
  }
})
