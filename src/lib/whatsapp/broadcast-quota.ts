// ============================================================
// Broadcast quota (migration 084, decision 0006 items 1, 2, 11).
//
// A pass reserves its recipients before it sends. One counts once it is
// handed to Meta, even if Meta rejects it; those never handed over are
// given back to the period the reservation charged.
//
// `db` is the service-role client, which alone may call these
// functions. `accountId` must come from a checked session or API key.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { errorForLog } from '@/lib/errors'

/**
 * Take `n` (at least 1) recipients from the quota. Returns the period
 * charged, or null when the plan has no room. Throws when that cannot
 * be told, so that nothing is sent.
 */
export async function reserveBroadcastQuota(
  db: SupabaseClient,
  accountId: string,
  n: number,
): Promise<string | null> {
  const { data, error } = await db.rpc('reserve_quota', {
    p_account_id: accountId,
    p_n: n,
  })
  if (error) throw new Error(`reserve_quota failed: ${error.code}`)
  if (data === null) return null
  if (typeof data !== 'string') throw new Error('reserve_quota answered no period')
  return data
}

/**
 * Give back `n` reserved recipients. Never throws: a failed release
 * only loses quota, and must not hide what the pass did.
 */
export async function releaseBroadcastQuota(
  db: SupabaseClient,
  accountId: string,
  period: string,
  n: number,
): Promise<void> {
  if (n <= 0) return
  try {
    const { error } = await db.rpc('release_quota', {
      p_account_id: accountId,
      p_period_start: period,
      p_n: n,
    })
    if (error) console.error('[broadcast-quota] release failed:', error.code)
  } catch (err) {
    console.error('[broadcast-quota] release failed:', errorForLog(err))
  }
}
