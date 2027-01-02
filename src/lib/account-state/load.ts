// ============================================================
// Account status for code that runs with the service role.
//
// Row-level security does not stop that role, so the webhook,
// the engines and the crons ask here before they act. A status
// that cannot be loaded is neither writable nor readable.
// Nothing is cached: a suspension takes effect at once.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { errorForLog } from '@/lib/errors'
import { getT } from '@/lib/i18n/translate'
import { STATE_MESSAGE_KEYS, isReadable, isWritable, writeRefusalCode } from './status'

export interface AccountState {
  /** null when it could not be loaded. */
  status: string | null
  writable: boolean
  readable: boolean
}

/** `accountId` must come from a checked source, never a request body. */
export async function loadAccountState(
  db: SupabaseClient,
  accountId: string,
): Promise<AccountState> {
  let status: string | null = null
  try {
    const { data, error } = await db
      .from('accounts')
      .select('status')
      .eq('id', accountId)
      .maybeSingle()
    if (error) console.error('[account-state] status load failed:', error.code)
    else status = (data as { status?: string } | null)?.status ?? null
  } catch (err) {
    console.error('[account-state] status load failed:', errorForLog(err))
  }
  return { status, writable: isWritable(status), readable: isReadable(status) }
}

/** What to record when a run stops because its account may no longer write. */
export function accountStoppedMessage(status: string | null): string {
  // Not loaded: do not claim to know why.
  if (status === null) return getT('LibErrors.send')('accountNotWritable')
  const code = writeRefusalCode(status) ?? 'account_suspended'
  return getT('LibErrors.auth')(STATE_MESSAGE_KEYS[code])
}

/** A broadcast pass renews its delivery lock after this many recipients. */
export const LEASE_RENEWAL_EVERY = 25

/** The accounts among `accountIds` that may write, for the cron sweeps. */
export async function writableAccountIds(
  db: SupabaseClient,
  accountIds: string[],
): Promise<string[]> {
  const ids = [...new Set(accountIds)]
  if (ids.length === 0) return []
  const { data, error } = await db.from('accounts').select('id, status').in('id', ids)
  if (error) {
    console.error('[account-state] status load failed:', error.code)
    return []
  }
  return ((data ?? []) as { id: string; status: string }[])
    .filter((row) => isWritable(row.status))
    .map((row) => row.id)
}
