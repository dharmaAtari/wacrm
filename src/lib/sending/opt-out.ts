// ============================================================
// Opt-out (migrations 087 and 088, decision 0007).
//
// The database calls use the service role. `accountId` must come
// from a checked session, API key or webhook.
// ============================================================

import { errorForLog } from '@/lib/errors'
import { supabaseAdmin } from '@/lib/supabase/admin'

const KEYWORDS: Record<string, 'stop' | 'start'> = {
  STOP: 'stop',
  UNSUBSCRIBE: 'stop',
  'STOP ALL': 'stop',
  'बंद': 'stop',
  'रोको': 'stop',
  START: 'start',
  SUBSCRIBE: 'start',
}

/** Whether the whole message is an opt-out or opt-in keyword. */
export function classifyOptKeyword(text: string): 'stop' | 'start' | null {
  const word = text.trim().replace(/\s+/g, ' ').toUpperCase()
  return Object.hasOwn(KEYWORDS, word) ? KEYWORDS[word] : null
}

/**
 * The identities the signature-verified webhook proves the sender has. Never
 * from a contact row or a request body. One is needed to opt back in.
 */
export interface ProvenIdentity {
  phone?: string | null
  waUserId?: string | null
}

/**
 * Opt a contact out or back in. Returns whether the state changed.
 *
 * `messageAt` is when Meta says the STOP or START was sent. The database needs
 * it to opt back in, and changes nothing for a START older than a STOP. A
 * STOP without it counts as sent now.
 */
export async function setOptOut(
  accountId: string,
  contactId: string,
  optedOut: boolean,
  source: 'keyword' | 'manual' | 'api',
  proven: ProvenIdentity,
  messageAt: Date | null = null,
): Promise<boolean> {
  // Only the contact, by writing START, opts back in (decision 0007).
  if (!optedOut && source !== 'keyword') throw new Error('only a keyword may opt a contact back in')
  const { data, error } = await supabaseAdmin().rpc('set_contact_opt_out', {
    p_account_id: accountId,
    p_contact_id: contactId,
    p_opted_out: optedOut,
    p_source: source,
    p_phone: proven.phone ?? null,
    p_user_id: proven.waUserId ?? null,
    p_message_at: messageAt?.toISOString() ?? null,
  })
  if (error) {
    // The code goes along, so the log can name it.
    throw Object.assign(new Error(`set_contact_opt_out failed: ${error.code}`), {
      code: error.code,
    })
  }
  if (typeof data !== 'boolean') throw new Error('set_contact_opt_out answered no result')
  return data
}

/**
 * Whether the contact row says opted out; true when it cannot be told. The
 * opt-out lists, which only the database's own functions can read, are not
 * looked at here: `authorize_send` reads them and still refuses.
 */
export async function isContactOptedOut(accountId: string, contactId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin()
      .from('contacts')
      .select('opted_out_at')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) console.error('[opt-out] read failed:', error.code)
    if (error || !data) return true
    return data.opted_out_at !== null
  } catch (err) {
    console.error('[opt-out] read failed:', errorForLog(err))
    return true
  }
}

/**
 * Cancel the contact's active flow runs and expire their waiting automations.
 * Uses the service role: `accountId` must come from a checked session or a
 * verified webhook. A failed write is logged, not thrown.
 */
export async function endContactRuns(accountId: string, contactId: string) {
  const { error: flowError } = await supabaseAdmin()
    .from('flow_runs')
    .update({
      status: 'cancelled',
      ended_at: new Date().toISOString(),
      end_reason: 'contact_opted_out',
    })
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('status', 'active')
  if (flowError) console.error('[opt-out] flow end failed:', flowError.code)

  const { error: waitError } = await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status: 'expired' })
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .in('status', ['pending', 'awaiting_reply'])
  if (waitError) console.error('[opt-out] wait expiry failed:', waitError.code)
}
