// ============================================================
// Plan limit refusals (migration 084, decision 0006).
//
// The database refuses with a check_violation whose message and
// hint are the same `plan_limit_*` code. The SQLSTATE alone says
// nothing: other check constraints use it too.
//
// Every `db` here is the service-role client, which alone may call
// `account_limit`. `accountId` must come from a checked source,
// never a request body.
// ============================================================

import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

import { errorForLog } from '@/lib/errors'
import { getT } from '@/lib/i18n/translate'

const LIMITS = {
  plan_limit_contacts: { key: 'max_contacts', message: 'contacts' },
  plan_limit_users: { key: 'max_users', message: 'users' },
  plan_limit_automations: { key: 'max_active_automations', message: 'automations' },
  plan_limit_broadcast_recipients: { key: 'max_broadcast_recipients', message: 'broadcasts' },
} as const

export type PlanLimitCode = keyof typeof LIMITS

export interface PlanLimitRefusal {
  code: PlanLimitCode
  /** null when it could not be read; the refusal stands. */
  limit: number | null
  used: number | null
}

/** The limit a database error refused on, or null for any other error. */
export function planLimitCode(error: unknown): PlanLimitCode | null {
  if (!error || typeof error !== 'object') return null
  const { message, hint } = error as { message?: unknown; hint?: unknown }
  return (
    (Object.keys(LIMITS) as PlanLimitCode[]).find(
      (code) => message === code || hint === code,
    ) ?? null
  )
}

async function countRows(
  query: PromiseLike<{ count: number | null; error: unknown }>,
): Promise<number> {
  const { count, error } = await query
  if (error || count === null) throw new Error('count failed')
  return count
}

async function loadUsed(
  db: SupabaseClient,
  accountId: string,
  code: PlanLimitCode,
): Promise<number> {
  const count = (table: string, column: string) =>
    db
      .from(table)
      .select(column, { count: 'exact', head: true })
      .eq('account_id', accountId)

  if (code === 'plan_limit_broadcast_recipients') return loadBroadcastUsed(db, accountId)
  if (code === 'plan_limit_users') return countRows(count('profiles', 'user_id'))
  if (code === 'plan_limit_automations') {
    const [automations, flows] = await Promise.all([
      countRows(count('automations', 'id').eq('is_active', true)),
      countRows(count('flows', 'id').eq('status', 'active')),
    ])
    return automations + flows
  }
  const { data, error } = await db
    .from('account_usage')
    .select('contacts_count')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !data) throw new Error('usage load failed')
  return (data as { contacts_count: number }).contacts_count
}

/** Recipients counted in the period `reserve_quota` charges now. */
async function loadBroadcastUsed(db: SupabaseClient, accountId: string): Promise<number> {
  const account = await db
    .from('accounts')
    .select('plans(broadcast_quota_period)')
    .eq('id', accountId)
    .maybeSingle()
  const plan = (account.data as { plans?: { broadcast_quota_period?: string } } | null)?.plans
  if (account.error || !plan) throw new Error('plan load failed')

  // The month in India time, as the database reckons it (UTC+05:30).
  const month = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7)
  const { data, error } = await db
    .from('usage_counters')
    .select('value')
    .eq('account_id', accountId)
    .eq('metric', 'broadcast_recipients')
    .eq(
      'period_start',
      plan.broadcast_quota_period === 'lifetime' ? '2000-01-01' : `${month}-01`,
    )
    .maybeSingle()
  if (error) throw new Error('usage load failed')
  return (data as { value: number } | null)?.value ?? 0
}

/** The limit of `code` for the account and how much of it is used. */
export async function loadPlanLimit(
  db: SupabaseClient,
  accountId: string,
  code: PlanLimitCode,
): Promise<PlanLimitRefusal> {
  try {
    const { data, error } = await db.rpc('account_limit', {
      p_account_id: accountId,
      p_key: LIMITS[code].key,
    })
    if (error || typeof data !== 'number') throw new Error('limit load failed')
    return { code, limit: data, used: await loadUsed(db, accountId, code) }
  } catch (err) {
    console.error('[plan-limit] load failed:', errorForLog(err))
    return { code, limit: null, used: null }
  }
}

/** The refusal a database error stands for, or null when it is not one. */
export async function planLimitRefusal(
  db: SupabaseClient,
  accountId: string,
  error: unknown,
): Promise<PlanLimitRefusal | null> {
  const code = planLimitCode(error)
  return code ? loadPlanLimit(db, accountId, code) : null
}

/** How many invitations of the account are still open: each counts as a seat. */
export async function countOpenInvitations(
  db: SupabaseClient,
  accountId: string,
): Promise<number | null> {
  try {
    return await countRows(
      db
        .from('account_invitations')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .is('accepted_at', null)
        .gt('expires_at', new Date().toISOString()),
    )
  } catch (err) {
    console.error('[plan-limit] invitation count failed:', errorForLog(err))
    return null
  }
}

export function planLimitMessage({ code, limit }: PlanLimitRefusal): string {
  const t = getT('LibErrors.planLimit')
  const key = LIMITS[code].message
  return limit === null ? t(`${key}Unknown`) : t(key, { limit })
}

/** The dashboard routes' answer. The public API uses its own envelope. */
export function planLimitResponse(refusal: PlanLimitRefusal): NextResponse {
  return NextResponse.json(
    { error: planLimitMessage(refusal), ...refusal },
    { status: 402 },
  )
}
