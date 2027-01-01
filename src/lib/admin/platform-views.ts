// What the overview, plans, activity log and settings screens of /admin decide
// in the browser. The server checks every change again.

/** `GET /api/admin/overview`. */
export interface Overview {
  by_status: Record<string, number>
  trials_ending_7d: { id: string; name: string; trial_ends_at: string | null }[]
  past_due: { id: string; name: string; grace_ends_at: string | null }[]
}

/** The largest `integer`, which in a plan means "no limit". */
export const UNLIMITED = 2147483647

export const PLAN_LIMITS = [
  'max_users',
  'max_contacts',
  'max_broadcast_recipients',
  'max_active_automations',
  'storage_mb',
] as const
export const PLAN_FLAGS = ['api_access', 'is_public'] as const

type PlanLimit = (typeof PLAN_LIMITS)[number]
type PlanFlag = (typeof PLAN_FLAGS)[number]

/** One item of `GET /api/admin/plans`, as far as the screen shows it. */
export type Plan = { id: string; name: string } & Record<PlanLimit, number> &
  Record<PlanFlag, boolean>

/** The plan form: a limit is typed text, unless Unlimited is chosen for it. */
export type PlanValues = Record<PlanLimit, string> &
  Record<PlanFlag, boolean> & { unlimited: Record<PlanLimit, boolean> }

export function planValues(plan: Plan): PlanValues {
  const limits = Object.fromEntries(
    PLAN_LIMITS.map((key) => [key, plan[key] === UNLIMITED ? '' : String(plan[key])]),
  ) as Record<PlanLimit, string>
  const unlimited = Object.fromEntries(
    PLAN_LIMITS.map((key) => [key, plan[key] === UNLIMITED]),
  ) as Record<PlanLimit, boolean>
  return { ...limits, unlimited, api_access: plan.api_access, is_public: plan.is_public }
}

/** The body of `PATCH /api/admin/plans/[id]`: only what changed. */
export function planChanges(plan: Plan, values: PlanValues): Record<string, unknown> {
  const changes: Record<string, unknown> = {}
  for (const key of PLAN_LIMITS) {
    const text = values[key].trim()
    // Anything but digits, also nothing, goes as typed for the server to refuse.
    const typed = /^\d+$/.test(text) ? Number(text) : text
    const limit = values.unlimited[key] ? UNLIMITED : typed
    if (limit !== plan[key]) changes[key] = limit
  }
  for (const key of PLAN_FLAGS) {
    if (values[key] !== plan[key]) changes[key] = values[key]
  }
  return changes
}

/** `GET /api/admin/settings`, as far as the screen shows it. */
export interface PlatformSettings {
  seller_name: string
  seller_address: string
  seller_state_code: string | null
  gst_registered: boolean
  seller_gstin: string | null
  gst_rate_bp: number
  sac_code: string | null
  invoice_prefix: string
  support_email: string | null
  new_orgs_paused: boolean
}

export interface SettingsValues {
  seller_name: string
  seller_address: string
  seller_state_code: string
  gst_registered: boolean
  seller_gstin: string
  /** A percentage; the server stores hundredths of a percent. */
  gst_rate: string
  sac_code: string
  invoice_prefix: string
  support_email: string
  new_orgs_paused: boolean
}

export const ratePercent = (basisPoints: number) => String(basisPoints / 100)

export function settingsValues(settings: PlatformSettings): SettingsValues {
  return {
    seller_name: settings.seller_name,
    seller_address: settings.seller_address,
    seller_state_code: settings.seller_state_code ?? '',
    gst_registered: settings.gst_registered,
    seller_gstin: settings.seller_gstin ?? '',
    gst_rate: ratePercent(settings.gst_rate_bp),
    sac_code: settings.sac_code ?? '',
    invoice_prefix: settings.invoice_prefix,
    support_email: settings.support_email ?? '',
    new_orgs_paused: settings.new_orgs_paused,
  }
}

const lines = (text: string) => text.replace(/\r\n?/g, '\n').trim()

/** The body of `PATCH /api/admin/settings`: only what changed. */
export function settingsChanges(
  stored: PlatformSettings,
  values: SettingsValues,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {}

  // These columns always hold text, so an empty one is sent as ''.
  for (const key of ['seller_name', 'seller_address', 'invoice_prefix'] as const) {
    const text = lines(values[key])
    if (text !== lines(stored[key])) changes[key] = text
  }
  // These may hold nothing, which is null and never ''.
  for (const key of ['seller_state_code', 'seller_gstin', 'sac_code', 'support_email'] as const) {
    const text = values[key].trim() || null
    if (text !== (stored[key] || null)) changes[key] = text
  }
  for (const key of ['gst_registered', 'new_orgs_paused'] as const) {
    if (values[key] !== stored[key]) changes[key] = values[key]
  }

  const rate = values.gst_rate.trim()
  // Anything but a percentage goes as typed, for the server to refuse.
  const basisPoints = /^\d+(\.\d{1,2})?$/.test(rate) ? Math.round(Number(rate) * 100) : rate
  if (basisPoints !== stored.gst_rate_bp) changes.gst_rate_bp = basisPoints

  return changes
}

const ERROR_KEYS = {
  invalid: 'invalid',
  internal_plan: 'internalPlan',
  forbidden: 'forbidden',
  not_found: 'notAllowed',
} as const

export type SaveErrorKey =
  | (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS]
  | 'rateLimited'
  | 'network'
  | 'unknown'

export type SaveError = { kind: 'error'; key: SaveErrorKey; fields: string[] }

export type SaveOutcome = { kind: 'done' } | { kind: 'mfa' } | SaveError

/** What a plan or settings change answered, as the screen shows it. */
export function saveOutcome(status: number, body: unknown): SaveOutcome {
  if (status >= 200 && status < 300) return { kind: 'done' }
  const raw = (typeof body === 'object' && body ? body : {}) as {
    code?: unknown
    fields?: unknown
  }
  if (raw.code === 'mfa_required') return { kind: 'mfa' }

  const fields = Array.isArray(raw.fields)
    ? raw.fields.filter((field): field is string => typeof field === 'string')
    : []
  const key: SaveErrorKey =
    status === 429
      ? 'rateLimited'
      : typeof raw.code === 'string' && Object.hasOwn(ERROR_KEYS, raw.code)
        ? ERROR_KEYS[raw.code as keyof typeof ERROR_KEYS]
        : 'unknown'
  return { kind: 'error', key, fields }
}

export type Load<T> =
  | { kind: 'loading' }
  | { kind: 'error' }
  /** `stale`: reading it again failed, so it may be out of date. */
  | { kind: 'ready'; data: T; stale?: boolean }

/** The view after a read; `data` is null when it failed. */
export function nextLoad<T>(current: Load<T>, data: T | null): Load<T> {
  if (data !== null) return { kind: 'ready', data }
  // What was loaded stays, and with it an open modal and its typed values.
  return current.kind === 'ready' ? { ...current, stale: true } : { kind: 'error' }
}

/** One item of `GET /api/admin/audit`. */
export interface AuditEntry {
  id: number | string
  created_at: string
  actor: string
  admin_email: string | null
  account_id: string | null
  account_name: string | null
  action: string
  details: unknown
}

const ACTIONS = {
  'org.create': 'org_create',
  'org.update': 'org_update',
  'org.status': 'org_status',
  'org.resend_setup': 'org_resend_setup',
  'plan.update': 'plan_update',
  'settings.update': 'settings_update',
} as const

/** The message key of an action, or null for one to show as it is. */
export function actionKey(action: string) {
  return Object.hasOwn(ACTIONS, action) ? ACTIONS[action as keyof typeof ACTIONS] : null
}

const ACTORS = ['system', 'razorpay', 'owner', 'admin'] as const

/** The message key of an actor, or null for one to show as it is. */
export function actorKey(actor: string) {
  return ACTORS.find((known) => known === actor) ?? null
}
