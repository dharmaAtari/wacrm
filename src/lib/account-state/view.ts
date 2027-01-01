// ============================================================
// What the interface shows for an account's status — pure, safe
// in the browser.
//
// The redirect is one-way. The dashboard sends a waiting or
// closed account to its status page; a status page leaves again
// only when a fresh load says `active`. A load that has not
// finished, or failed, never moves anyone.
// ============================================================

import type { AccountLifecycleStatus } from '@/types'
import { isWritable } from './status'

const STATUSES: readonly AccountLifecycleStatus[] = [
  'created',
  'pending',
  'trial',
  'active',
  'past_due',
  'suspended',
  'cancelled',
]

const NUMERIC_LIMITS = [
  'max_users',
  'max_contacts',
  'max_broadcast_recipients',
  'max_active_automations',
  'storage_mb',
] as const

export type AccountLimits = Record<(typeof NUMERIC_LIMITS)[number], number> & {
  api_access: boolean
}

/** `GET /api/account/state`, with the names of architecture section 8.2. */
export interface AccountStateResponse {
  status: AccountLifecycleStatus
  plan: { id: string; name: string }
  writable: boolean
  trial_ends_at: string | null
  grace_ends_at: string | null
  current_period_end: string | null
  suspended_reason: string | null
  limits: AccountLimits
}

export interface AccountRow {
  status: string
  trial_ends_at: string | null
  grace_ends_at: string | null
  current_period_end: string | null
  suspended_reason: string | null
  limit_overrides: unknown
}

export type PlanRow = { id: string; name: string } & AccountLimits

/** An override on the account replaces the plan's limit. */
export function buildAccountStateResponse(
  account: AccountRow,
  plan: PlanRow,
): AccountStateResponse {
  const overrides = (account.limit_overrides ?? {}) as Record<string, unknown>
  const limits = {
    api_access:
      typeof overrides.api_access === 'boolean' ? overrides.api_access : plan.api_access,
  } as AccountLimits
  for (const key of NUMERIC_LIMITS) {
    const override = overrides[key]
    limits[key] = typeof override === 'number' ? override : plan[key]
  }
  return {
    status: account.status as AccountLifecycleStatus,
    plan: { id: plan.id, name: plan.name },
    writable: isWritable(account.status),
    trial_ends_at: account.trial_ends_at,
    grace_ends_at: account.grace_ends_at,
    current_period_end: account.current_period_end,
    suspended_reason: account.suspended_reason,
    limits,
  }
}

export type AccountStateLoad =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ok'; state: AccountStateResponse }

/** A load that hangs would keep the app on its spinner. */
const TIMEOUT_MS = 10_000

export async function fetchAccountState(
  request: typeof fetch = fetch,
): Promise<AccountStateLoad> {
  try {
    const response = await request('/api/account/state', {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) return { kind: 'error' }
    const state = (await response.json()) as AccountStateResponse
    return STATUSES.includes(state?.status) ? { kind: 'ok', state } : { kind: 'error' }
  } catch {
    return { kind: 'error' }
  }
}

/**
 * Whether the dashboard should try to start the trial now. `tried` makes it
 * once per visit, so an account that stays `created` cannot loop.
 */
export function shouldStartTrial(load: AccountStateLoad, tried: boolean): boolean {
  return !tried && load.kind === 'ok' && load.state.status === 'created'
}

/**
 * Asks the server to start the trial. It reports nothing: the caller reloads
 * the state, which says what happened.
 */
export async function startTrial(request: typeof fetch = fetch): Promise<void> {
  try {
    await request('/api/account/start-trial', {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    // The reloaded state is still `created`, and the waiting screen offers a retry.
  }
}

/** Where the dashboard sends this account, or null to stay. */
export function dashboardRedirect(
  load: AccountStateLoad,
  trialTried: boolean,
): '/account/pending' | '/account/cancelled' | null {
  if (load.kind !== 'ok') return null
  switch (load.state.status) {
    case 'created':
      return trialTried ? '/account/pending' : null
    case 'pending':
      return '/account/pending'
    case 'cancelled':
      return '/account/cancelled'
    default:
      return null
  }
}

/**
 * What a status page shows. It follows the loaded status rather than its own
 * address, so the two pages never send anyone to each other. `leave` is the
 * only outcome that moves the person without being asked.
 */
export function statusScreen(
  load: AccountStateLoad,
): 'loading' | 'error' | 'created' | 'pending' | 'cancelled' | 'open' | 'leave' {
  if (load.kind !== 'ok') return load.kind
  switch (load.state.status) {
    case 'created':
      return 'created'
    case 'pending':
      return 'pending'
    case 'cancelled':
      return 'cancelled'
    case 'active':
      return 'leave'
    default:
      return 'open'
  }
}

/** The banner above every dashboard page, if any. */
export function bannerFor(
  load: AccountStateLoad,
): 'suspended' | 'past_due' | 'error' | null {
  if (load.kind === 'error') return 'error'
  if (load.kind !== 'ok') return null
  const { status } = load.state
  return status === 'suspended' || status === 'past_due' ? status : null
}
