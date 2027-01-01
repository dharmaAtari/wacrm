// ============================================================
// The usage of one account, for `GET /api/account/usage`.
//
// `db` is the service-role client: `account_limit` is granted to
// it alone. `accountId` must come from the session, never from a
// request. Anything that cannot be read throws, so that nothing
// unknown is ever shown as unlimited or as zero.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { loadUsed } from './limits'
import type { AccountUsage } from './usage'

/** The "no limit" of the internal plan (migration 077). */
const NO_LIMIT = 2147483647

interface PlanInfo {
  id: string
  name: string
  broadcast_quota_period: string
}

async function loadPlan(db: SupabaseClient, accountId: string): Promise<PlanInfo> {
  const { data, error } = await db
    .from('accounts')
    .select('plans(id, name, broadcast_quota_period)')
    .eq('id', accountId)
    .maybeSingle()
  const plan = (data as { plans?: PlanInfo | null } | null)?.plans
  if (error || !plan) throw new Error('plan load failed')
  return plan
}

/** The limit in force: the account's override, else the plan's. */
async function loadLimit(
  db: SupabaseClient,
  accountId: string,
  planId: string,
  key: string,
): Promise<number | null> {
  const { data, error } = await db.rpc('account_limit', {
    p_account_id: accountId,
    p_key: key,
  })
  if (!error) {
    const internal = planId === 'internal'
    if (internal && (data === null || data === NO_LIMIT)) return null
    if (typeof data === 'number') return data
  }
  throw new Error(`limit load failed: ${key}`)
}

async function loadStorageUsed(db: SupabaseClient, accountId: string): Promise<number> {
  const { data, error } = await db.rpc('account_storage_bytes', { p_account_id: accountId })
  if (error || typeof data !== 'number') throw new Error('storage load failed')
  return data
}

async function loadApiAccess(db: SupabaseClient, accountId: string): Promise<boolean> {
  const { data, error } = await db.rpc('account_has_api_access', { p_account_id: accountId })
  if (error || typeof data !== 'boolean') throw new Error('api access load failed')
  return data
}

export async function loadAccountUsage(
  db: SupabaseClient,
  accountId: string,
): Promise<AccountUsage> {
  const plan = await loadPlan(db, accountId)
  const limit = (key: string) => loadLimit(db, accountId, plan.id, key)

  const [
    maxUsers,
    maxContacts,
    maxRecipients,
    maxAutomations,
    storageMb,
    users,
    contacts,
    automations,
    recipients,
    storage,
    apiAccess,
  ] = await Promise.all([
    limit('max_users'),
    limit('max_contacts'),
    limit('max_broadcast_recipients'),
    limit('max_active_automations'),
    limit('storage_mb'),
    loadUsed(db, accountId, 'plan_limit_users'),
    loadUsed(db, accountId, 'plan_limit_contacts'),
    loadUsed(db, accountId, 'plan_limit_automations'),
    loadUsed(db, accountId, 'plan_limit_broadcast_recipients'),
    loadStorageUsed(db, accountId),
    loadApiAccess(db, accountId),
  ])

  return {
    plan: { id: plan.id, name: plan.name },
    users: { used: users, limit: maxUsers },
    contacts: { used: contacts, limit: maxContacts },
    active_automations: { used: automations, limit: maxAutomations },
    broadcast_recipients: {
      used: recipients,
      limit: maxRecipients,
      period: plan.broadcast_quota_period === 'lifetime' ? 'lifetime' : 'month',
    },
    storage_bytes: { used: storage, limit: storageMb === null ? null : storageMb * 1048576 },
    api_access: apiAccess,
  }
}
