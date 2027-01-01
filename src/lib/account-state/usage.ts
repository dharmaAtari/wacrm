// ============================================================
// Usage against the plan's limits — `GET /api/account/usage`,
// as the browser reads it. Pure apart from the request.
//
// This only words and warns. The server and the database
// refuse at a limit whatever the browser thinks.
// ============================================================

import { planLimitCode, planLimitMessage } from './limit-messages'

/** `limit` null is unlimited, which only the internal plan has. */
export interface UsageCount {
  used: number
  limit: number | null
}

export interface AccountUsage {
  plan: { id: string; name: string }
  users: UsageCount
  contacts: UsageCount
  active_automations: UsageCount
  broadcast_recipients: UsageCount & { period: 'month' | 'lifetime' }
  storage_bytes: UsageCount
  api_access: boolean
}

export type UsageLevel = 'normal' | 'warning' | 'full'

/** Warning from 80% of the limit, full at it. */
export function usageLevel(used: number, limit: number): UsageLevel {
  if (used >= limit) return 'full'
  return used * 5 >= limit * 4 ? 'warning' : 'normal'
}

const TIMEOUT_MS = 10_000

/** The usage, or null when it cannot be read. */
export async function fetchAccountUsage(
  request: typeof fetch = fetch,
): Promise<AccountUsage | null> {
  try {
    const response = await request('/api/account/usage', {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) return null
    const body = (await response.json()) as AccountUsage
    const complete = [
      body?.users,
      body?.contacts,
      body?.active_automations,
      body?.broadcast_recipients,
      body?.storage_bytes,
    ].every((count) => typeof count?.used === 'number')
    return complete && body.plan ? body : null
  } catch {
    return null
  }
}

/** Recipients that still fit; null when there is no limit. */
export function remainingBroadcastQuota(usage: AccountUsage): number | null {
  const { used, limit } = usage.broadcast_recipients
  return limit === null ? null : Math.max(0, limit - used)
}

/**
 * What to tell a person whose contact the database refused, or null when the
 * error is not that refusal.
 */
export async function contactLimitMessage(
  error: unknown,
  request: typeof fetch = fetch,
): Promise<string | null> {
  const code = planLimitCode(error)
  if (code !== 'plan_limit_contacts') return null
  const usage = await fetchAccountUsage(request)
  return planLimitMessage({ code, limit: usage?.contacts.limit ?? null })
}

/**
 * What to tell a person whose contact could not be saved: the limit when that
 * is why, else the caller's translated message. Never the error's own text.
 */
export async function contactSaveFailure(
  error: unknown,
  fallback: string,
  request: typeof fetch = fetch,
): Promise<string> {
  return (await contactLimitMessage(error, request)) ?? fallback
}
