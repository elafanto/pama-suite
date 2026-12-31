import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import {
  getSupabase,
  isSupabaseConfigured,
  isHostedDeploy,
  saveSupabaseKeys,
} from '@/services/supabase'
import { normalizeRole, effectiveRole, type AppRole } from '@/services/access'

function readPreview(): AppRole | null {
  const raw = localStorage.getItem('pama_role_preview')
  if (raw === 'clerk' || raw === 'accountant') return raw
  return null
}

function rememberCloudRole(next: AppRole) {
  localStorage.setItem('pama_cloud_role', next)
}

export const useAuthStore = defineStore('auth', () => {
  const user = ref<{ id: string; email: string } | null>(null)
  const orgId = ref<string | null>(localStorage.getItem('pama_org_id'))
  const role = ref<AppRole>(normalizeRole(localStorage.getItem('pama_cloud_role')))
  const previewRole = ref<AppRole | null>(readPreview())
  const members = ref<{ email: string; role: string }[]>([])
  const loading = ref(false)
  const initialized = ref(false)
  const error = ref('')
  const orgSetupError = ref('')
  const statusMessage = ref('')
  /** Bump after manual key save so computed isConfigured refreshes. */
  const configVersion = ref(0)
  let authSubscription: { unsubscribe: () => void } | null = null

  const isConfigured = computed(() => {
    configVersion.value
    return isSupabaseConfigured()
  })
  const isLoggedIn = computed(() => !!user.value)
  const canSync = computed(() => isConfigured.value && !!user.value && !!orgId.value)
  const screenRole = computed(() => (isLoggedIn.value ? effectiveRole(role.value, previewRole.value) : 'owner'))

  async function applySupabaseKeys(url: string, anon: string): Promise<boolean> {
    if (!url.trim() || !anon.trim()) {
      error.value = 'Both the URL and the anon key are required'
      return false
    }
    try {
      saveSupabaseKeys(url, anon)
      user.value = null
      orgId.value = null
      localStorage.removeItem('pama_org_id')
      configVersion.value++
      initialized.value = false
      await init()
      return isSupabaseConfigured()
    } catch (err: any) {
      error.value = err?.message || 'Could not save the Supabase keys'
      return false
    }
  }

  /** Human-readable reason sync is blocked; null when sync is allowed. */
  const syncBlockReason = computed((): string | null => {
    configVersion.value
    if (!isSupabaseConfigured()) {
      if (isHostedDeploy()) {
        return 'Supabase is not connected.\n\nOption A (recommended): Paste the URL and anon key in Settings below → Save & Connect.\n\nOption B: Vercel → Environment Variables → VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY → Redeploy.'
      }
      return 'Supabase is not connected.\n\nOption A: Paste the URL and anon key below → Save & Connect.\n\nOption B: Add the keys in .env.local → restart npm run dev.'
    }
    if (!user.value) {
      return 'Sign in required for cloud sync.\n\nGo to Login (/login) and sign in with your Supabase account.'
    }
    if (!orgId.value) {
      if (orgSetupError.value) {
        return `Organization setup failed:\n\n${orgSetupError.value}\n\nFix: Supabase → SQL Editor → run migrations 003 through 007 in order\n\nThen click "Setup Organization" in Settings.`
      }
      return 'Organization not ready yet.\n\nSettings → Cloud Sync → click "Setup Organization".\n\nIf an error appears, run Supabase SQL migrations 003 through 007 (see SETUP.md).'
    }
    return null
  })

  async function init() {
    const sb = getSupabase()
    if (!sb) {
      initialized.value = true
      statusMessage.value = 'Supabase not configured'
      return
    }
    loading.value = true
    statusMessage.value = 'Checking saved login...'
    authSubscription?.unsubscribe()
    authSubscription = null
    try {
      const sessionResult = await Promise.race([
        sb.auth.getSession(),
        new Promise<Awaited<ReturnType<typeof sb.auth.getSession>>>((resolve) =>
          setTimeout(() => resolve({ data: { session: null }, error: null } as Awaited<ReturnType<typeof sb.auth.getSession>>), 8000),
        ),
      ])
      const { data, error: sessionErr } = sessionResult
      if (sessionErr) {
        error.value = sessionErr.message
        statusMessage.value = 'Saved login check failed'
      }
      if (data?.session?.user) {
        user.value = { id: data.session.user.id, email: data.session.user.email || '' }
        statusMessage.value = `Signed in as ${user.value.email}`
        await loadOrg()
      } else {
        user.value = null
        statusMessage.value = 'Not signed in'
      }
      const { data: listener } = sb.auth.onAuthStateChange((event, session) => {
        if (session?.user) {
          user.value = { id: session.user.id, email: session.user.email || '' }
          statusMessage.value = `Signed in as ${user.value.email}`
          loadOrg()
        } else {
          user.value = null
          statusMessage.value = 'Not signed in'
          if (event === 'SIGNED_OUT') {
            orgId.value = null
            localStorage.removeItem('pama_org_id')
          }
        }
      })
      authSubscription = listener.subscription
    } catch (err: any) {
      error.value = err?.message || 'Auth init failed'
      statusMessage.value = 'Could not check saved login'
    } finally {
      initialized.value = true
      loading.value = false
    }
  }

  async function loadOrg(): Promise<boolean> {
    const sb = getSupabase()
    if (!sb || !user.value) return false
    orgSetupError.value = ''

    const { data: prof, error: profErr } = await sb
      .from('profiles')
      .select('org_id')
      .eq('id', user.value.id)
      .maybeSingle()

    if (profErr) {
      orgSetupError.value = profErr.message
      orgId.value = null
      localStorage.removeItem('pama_org_id')
      return false
    }

    if (prof?.org_id) {
      orgId.value = prof.org_id
      localStorage.setItem('pama_org_id', prof.org_id)
      const { data: member } = await sb
        .from('org_members')
        .select('role')
        .eq('user_id', user.value.id)
        .eq('org_id', prof.org_id)
        .maybeSingle()
      role.value = normalizeRole(member?.role)
      rememberCloudRole(role.value)
      return true
    }

    orgId.value = null
    localStorage.removeItem('pama_org_id')

    const displayName = user.value.email.split('@')[0] || 'User'
    const { data: bootId, error: bootErr } = await sb.rpc('bootstrap_user_org', { display_name: displayName })

    if (!bootErr && bootId) {
      orgId.value = bootId as string
      localStorage.setItem('pama_org_id', bootId as string)
      role.value = 'owner'
      rememberCloudRole('owner')
      return true
    }

    orgSetupError.value = bootErr?.message || 'Could not create organization. Run the latest Supabase migrations and try again.'
    return false
  }

  async function ensureOrgSetup(): Promise<boolean> {
    if (!user.value) {
      error.value = 'Sign in first'
      return false
    }
    loading.value = true
    try {
      return await loadOrg()
    } finally {
      loading.value = false
    }
  }

  async function signIn(email: string, password: string) {
    error.value = ''
    statusMessage.value = ''
    const sb = getSupabase()
    if (!sb) {
      error.value = 'Save the Supabase URL and anon key in Settings → Cloud Sync first (Save & Connect).'
      return false
    }
    loading.value = true
    statusMessage.value = 'Signing in...'
    try {
      const { data: sessionData, error: err } = await sb.auth.signInWithPassword({ email, password })
      if (err) { error.value = err.message; statusMessage.value = 'Sign in failed'; return false }
      if (sessionData.session?.user) {
        user.value = { id: sessionData.session.user.id, email: sessionData.session.user.email || '' }
        statusMessage.value = `Signed in as ${user.value.email}`
        await loadOrg()
        return true
      }
      error.value = 'Sign-in did not complete. Check the email and password, or confirm that email verification is still pending.'
      statusMessage.value = 'Sign in incomplete'
      return false
    } finally {
      loading.value = false
    }
  }

  async function signUp(email: string, password: string) {
    error.value = ''
    statusMessage.value = ''
    const sb = getSupabase()
    if (!sb) {
      error.value = 'Save the Supabase URL and anon key in Settings → Cloud Sync first (Save & Connect).'
      return false
    }
    loading.value = true
    statusMessage.value = 'Creating account...'
    try {
      const { error: err } = await sb.auth.signUp({ email, password })
      if (err) { error.value = err.message; statusMessage.value = 'Sign up failed'; return false }
      statusMessage.value = 'Account created. Confirm the email, then sign in.'
      return true
    } finally {
      loading.value = false
    }
  }

  async function signOut() {
    const sb = getSupabase()
    await sb?.auth.signOut()
    user.value = null
    orgId.value = null
    role.value = 'owner'
    previewRole.value = null
    members.value = []
    statusMessage.value = 'Signed out'
    localStorage.removeItem('pama_org_id')
    localStorage.removeItem('pama_cloud_role')
    localStorage.removeItem('pama_role_preview')
  }

  function setPreview(next: AppRole | null) {
    if (role.value !== 'owner') return
    previewRole.value = next && next !== 'owner' ? next : null
    if (previewRole.value) localStorage.setItem('pama_role_preview', previewRole.value)
    else localStorage.removeItem('pama_role_preview')
  }

  async function setMemberRole(email: string, next: AppRole): Promise<string> {
    const sb = getSupabase()
    if (!sb) return 'Connect to the cloud first'
    const { data, error: err } = await sb.rpc('set_org_member_role', {
      member_email: email.trim(),
      new_role: next,
    })
    if (err) return err.message
    await loadMembers()
    return `Role saved: ${data || next}`
  }

  async function loadMembers() {
    const sb = getSupabase()
    if (!sb || role.value !== 'owner') {
      members.value = []
      return
    }
    const { data, error: err } = await sb.rpc('list_org_members')
    if (err) return
    members.value = (data || []) as { email: string; role: string }[]
  }

  return {
    user, orgId, role, previewRole, screenRole, members, loading, initialized, error, orgSetupError, statusMessage, isConfigured, isLoggedIn, canSync, syncBlockReason,
    init, signIn, signUp, signOut, applySupabaseKeys, ensureOrgSetup, setPreview, setMemberRole, loadMembers,
  }
})
