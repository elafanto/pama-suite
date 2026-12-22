export type AppRole = 'owner' | 'clerk' | 'accountant'

const CLERK = new Set([
  '/dashboard',
  '/billing',
  '/purchases',
  '/parties',
  '/items',
  '/login',
])

const ACCOUNTANT = new Set([
  ...CLERK,
  '/inventory',
  '/accounting',
  '/reports',
])

export function normalizeRole(value: unknown): AppRole {
  if (value === 'clerk' || value === 'accountant' || value === 'owner') return value
  return 'owner'
}

/** Cloud role wins. Preview only changes an owner's screen, never a real clerk. */
export function effectiveRole(cloud: AppRole, preview: AppRole | null): AppRole {
  if (cloud === 'owner' && preview && preview !== 'owner') return preview
  return cloud
}

export function canOpenPath(cloud: AppRole, preview: AppRole | null, path: string): boolean {
  if (path === '/login') return true
  // Settings stays open for the real owner so a preview can be turned off.
  if (path === '/settings') return cloud === 'owner'
  const role = effectiveRole(cloud, preview)
  if (role === 'owner') return true
  const allowed = role === 'clerk' ? CLERK : ACCOUNTANT
  return allowed.has(path)
}

/** Payroll tables stay owner-only on sync. Missing role is treated as owner. */
export function cloudRoleAllowsPayroll(): boolean {
  try {
    return normalizeRole(localStorage.getItem('pama_cloud_role') || 'owner') === 'owner'
  } catch {
    return true
  }
}
