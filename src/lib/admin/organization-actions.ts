// What the organization details modal and the list filters decide in the
// browser. The server checks every one of these again.

/** `GET /api/admin/organizations/[id]`. */
export interface OrganizationDetail {
  account: {
    id: string
    name: string
    slug: string
    status: string
    plan_id: string
    trial_days: number
    trial_ends_at: string | null
    current_period_end: string | null
    grace_ends_at: string | null
    suspended_at: string | null
    suspended_reason: string | null
    cancelled_at: string | null
    delete_after: string | null
    created_at: string
  }
  plan: { id: string; name: string }
  usage: { users: number; contacts: number; automations: number; whatsapp_connected: boolean }
  owner: { email: string | null; last_sign_in_at: string | null }
}

export interface ListFilters {
  status: string
  plan: string
}

/** The query of `GET /api/admin/organizations`; an empty filter is left out. */
export function listQuery(filters: ListFilters, cursor?: string): string {
  const query = new URLSearchParams()
  if (cursor) query.set('cursor', cursor)
  if (filters.status) query.set('status', filters.status)
  if (filters.plan) query.set('plan', filters.plan)
  const text = query.toString()
  return text ? `?${text}` : ''
}

export type OrganizationAction =
  | 'edit'
  | 'activate'
  | 'reactivate'
  | 'restartTrial'
  | 'resend'
  | 'suspend'
  | 'cancel'

/** The buttons of the details modal (docs/SAAS_ARCHITECTURE.md 7.1). */
export function availableActions({
  canManage,
  status,
  ownerSignedIn,
}: {
  canManage: boolean
  status: string
  ownerSignedIn: boolean
}): OrganizationAction[] {
  if (!canManage) return []
  const offered: [OrganizationAction, boolean][] = [
    ['edit', true],
    ['activate', status === 'pending'],
    ['reactivate', status === 'suspended' || status === 'cancelled'],
    ['restartTrial', status === 'suspended'],
    ['resend', !ownerSignedIn && status !== 'pending'],
    // From cancelled, suspending would give read access back. From pending,
    // reactivating afterwards would land on active and skip the trial.
    ['suspend', !['pending', 'suspended', 'cancelled'].includes(status)],
    ['cancel', ['trial', 'active', 'past_due', 'suspended'].includes(status)],
  ]
  return offered.flatMap(([action, allowed]) => (allowed ? [action] : []))
}

export type StatusAction = 'suspend' | 'cancel' | 'activate' | 'reactivate' | 'restartTrial'

export const REASONS = {
  suspend: ['policy', 'non_payment', 'requested'],
  cancel: ['policy', 'requested'],
} as const

/** The body of `POST [id]/status`, or null while a needed reason is missing. */
export function statusBody(
  action: StatusAction,
  reason: string,
): { to: string; reason?: string } | null {
  if (action === 'reactivate') return { to: 'active' }
  if (action === 'activate' || action === 'restartTrial') return { to: 'trial' }
  if (!reason) return null
  return { to: action === 'suspend' ? 'suspended' : 'cancelled', reason }
}

/** A timestamp as the local day a date input holds. */
export function dateInputValue(timestamp: string | null): string {
  if (!timestamp) return ''
  const at = new Date(timestamp)
  const two = (value: number) => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`
}

export interface EditValues {
  name: string
  slug: string
  plan_id: string
  trial_ends: string
}

/** The body of `PATCH [id]`: only what changed. */
export function editChanges(
  account: Pick<OrganizationDetail['account'], 'name' | 'slug' | 'plan_id' | 'trial_ends_at'>,
  values: EditValues,
): Record<string, string> {
  const changes: Record<string, string> = {}
  if (values.name.trim() !== account.name) changes.name = values.name.trim()
  if (values.slug !== account.slug) changes.slug = values.slug
  if (values.plan_id !== account.plan_id) changes.plan_id = values.plan_id
  if (values.trial_ends && values.trial_ends !== dateInputValue(account.trial_ends_at)) {
    // Without a zone this is read as local time: the trial ends with that day.
    const end = new Date(`${values.trial_ends}T23:59:59`)
    // A date that cannot be read goes as typed, for the server to refuse.
    changes.trial_ends_at = Number.isNaN(end.getTime()) ? values.trial_ends : end.toISOString()
  }
  return changes
}

const ERROR_KEYS = {
  invalid: 'invalid',
  slug_taken: 'slugTaken',
  slug_reserved: 'slugReserved',
  invalid_transition: 'invalidTransition',
  account_belongs_to_platform_admin: 'platformAdmin',
  owner_already_active: 'ownerAlreadyActive',
  not_provisioned: 'notProvisioned',
  email_failed: 'resendFailed',
  forbidden: 'forbidden',
  not_found: 'notFound',
} as const

export type ChangeErrorKey =
  | (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS]
  | 'trialEnd'
  | 'resendLimit'
  | 'rateLimited'
  | 'network'
  | 'unknown'

export type ChangeError = { kind: 'error'; key: ChangeErrorKey; fields: string[] }

export type ChangeOutcome = { kind: 'done' } | { kind: 'mfa' } | ChangeError

/** What a changing route answered, as the screen shows it. */
export function changeOutcome(
  action: OrganizationAction,
  status: number,
  body: unknown,
): ChangeOutcome {
  if (status >= 200 && status < 300) return { kind: 'done' }
  const raw = (typeof body === 'object' && body ? body : {}) as {
    code?: unknown
    fields?: unknown
  }
  if (raw.code === 'mfa_required') return { kind: 'mfa' }

  const fields = Array.isArray(raw.fields)
    ? raw.fields.filter((field): field is string => typeof field === 'string')
    : []
  let key: ChangeErrorKey = 'unknown'
  if (status === 429) key = action === 'resend' ? 'resendLimit' : 'rateLimited'
  else if (fields.includes('trial_ends_at')) key = 'trialEnd'
  else if (typeof raw.code === 'string' && Object.hasOwn(ERROR_KEYS, raw.code)) {
    key = ERROR_KEYS[raw.code as keyof typeof ERROR_KEYS]
  }
  return { kind: 'error', key, fields }
}

/** The actions that have a modal of their own, where they are confirmed. */
export type ActionModal = 'edit' | 'suspend' | 'cancel'

export interface ActionRequest {
  action: OrganizationAction
  /** After `/api/admin/organizations/[id]`. */
  path: '' | '/status' | '/resend-setup'
  method: 'POST' | 'PATCH'
  body: unknown
}

/** What a confirmed status change sends, or null while a reason is missing. */
export function statusRequest(action: StatusAction, reason: string): ActionRequest | null {
  const body = statusBody(action, reason)
  return body && { action, path: '/status', method: 'POST', body }
}

/** What pressing a button of the details modal does. */
export function clickStep(
  action: OrganizationAction,
): { open: ActionModal } | { send: ActionRequest } {
  if (action === 'edit' || action === 'suspend' || action === 'cancel') return { open: action }
  const send: ActionRequest | null =
    action === 'resend'
      ? { action, path: '/resend-setup', method: 'POST', body: {} }
      : statusRequest(action, '')
  // Only suspend and cancel need a reason, and both returned above.
  return { send: send! }
}

/** The modals once a change was answered: a refusal leaves the open one open. */
export function afterChange(
  open: ActionModal | null,
  action: OrganizationAction,
  outcome: Exclude<ChangeOutcome, { kind: 'mfa' }>,
): { open: ActionModal | null; failure: ChangeError | null; emailSent: boolean } {
  return outcome.kind === 'done'
    ? { open: null, failure: null, emailSent: action === 'resend' }
    : { open, failure: outcome, emailSent: false }
}

export type DetailView =
  | { kind: 'loading' }
  | { kind: 'error' }
  /** `stale`: reading it again failed, so it may be out of date. */
  | { kind: 'ready'; detail: OrganizationDetail; stale?: boolean }

/** The view after a read; `detail` is null when it failed. */
export function nextView(current: DetailView, detail: OrganizationDetail | null): DetailView {
  if (detail) return { kind: 'ready', detail }
  // What was loaded stays, and with it the open modal and its typed values.
  return current.kind === 'ready' ? { ...current, stale: true } : { kind: 'error' }
}
