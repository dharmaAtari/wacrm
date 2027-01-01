// ============================================================
// The overview, plans, activity log and settings of /admin
// (docs/SAAS_ARCHITECTURE.md 6.2 and 8.1, decisions 0004 and 0005).
//
// Server-only, under the same rules as `organizations.ts`: every caller has
// passed `requirePlatformAdmin`, changes go through the `admin_*`
// functions, and no email address or error text is logged.
// ============================================================

import { NotFoundError, type PlatformAdmin } from '@/lib/auth/platform-admin'
import { hasControlCharacter } from '@/lib/errors'
import { supabaseAdmin } from '@/lib/supabase/admin'

import {
  ACCOUNT_STATUSES,
  EMAIL,
  failure,
  OrganizationError,
  readCursor,
  UUID,
  writeCursor,
} from './organizations'
import type { RequestMeta } from './request'

// ---------- overview ----------

const LIST_SIZE = 50
const ENDING_SOON_MS = 7 * 24 * 60 * 60 * 1000

export async function getOverview(
  // Not read: asking for it keeps this behind requirePlatformAdmin.
  _admin: PlatformAdmin,
  now = Date.now(),
) {
  const db = supabaseAdmin()

  const byStatus = Promise.all(
    ACCOUNT_STATUSES.map(async (status) => {
      const { count, error } = await db
        .from('accounts')
        .select('id', { count: 'exact', head: true })
        .eq('status', status)
      if (error || count === null) throw failure('count', error)
      return [status, count] as const
    }),
  )
  const trials = db
    .from('accounts')
    .select('id, name, trial_ends_at')
    .eq('status', 'trial')
    .gte('trial_ends_at', new Date(now).toISOString())
    .lte('trial_ends_at', new Date(now + ENDING_SOON_MS).toISOString())
    .order('trial_ends_at', { ascending: true })
    .limit(LIST_SIZE)
  const pastDue = db
    .from('accounts')
    .select('id, name, grace_ends_at')
    .eq('status', 'past_due')
    .order('grace_ends_at', { ascending: true })
    .limit(LIST_SIZE)

  const [counts, ending, due] = await Promise.all([byStatus, trials, pastDue])
  if (ending.error) throw failure('accounts read', ending.error)
  if (due.error) throw failure('accounts read', due.error)

  return {
    by_status: Object.fromEntries(counts),
    trials_ending_7d: ending.data,
    past_due: due.data,
  }
}

// ---------- request bodies ----------

type Check = (value: unknown) => boolean

const isBoolean: Check = (value) => typeof value === 'boolean'
const wholeNumber =
  (min: number, max: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value)
const textUpTo =
  (max: number): Check =>
  (value) =>
    typeof value === 'string' && value.length <= max && !hasControlCharacter(value)
const matching =
  (shape: RegExp): Check =>
  (value) =>
    typeof value === 'string' && shape.test(value)

/** A body with at least one of the keys in `rules`, and nothing else. */
function parsePatch(body: unknown, rules: Record<string, Check>): Record<string, unknown> {
  if (typeof body !== 'object' || !body || Array.isArray(body)) {
    throw new OrganizationError('invalid')
  }
  const entries = Object.entries(body)
  if (entries.length === 0 || entries.some(([key]) => !Object.hasOwn(rules, key))) {
    throw new OrganizationError('invalid')
  }

  const patch = Object.fromEntries(
    entries.map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]),
  )
  const fields = Object.keys(patch).filter((key) => !rules[key](patch[key]))
  if (fields.length > 0) throw new OrganizationError('invalid', fields)
  return patch
}

/** What an `admin_*` function refused, as the admin is told it. */
function refusal(what: string, error: { code?: string; message?: string }): Error {
  // The table holds the rule "GST needs a GSTIN": only it knows what is stored.
  if (error.code === '23514' && error.message?.includes('"platform_settings_check"')) {
    return new OrganizationError('invalid', ['seller_gstin'])
  }
  switch (error.message) {
    case 'internal_plan_locked':
      return new OrganizationError('internal_plan')
    case 'plan_not_found':
    case 'not_platform_admin':
      return new NotFoundError()
    default:
      return failure(what, error)
  }
}

// ---------- plans ----------

// The largest `integer`, which in a plan means "no limit".
const LIMIT_MAX = 2147483647
// The same rule as the check on `plans.id`.
const PLAN_ID = /^[a-z][a-z0-9_]{1,30}$/

const PLAN_RULES: Record<string, Check> = {
  max_users: wholeNumber(1, LIMIT_MAX),
  max_contacts: wholeNumber(0, LIMIT_MAX),
  max_broadcast_recipients: wholeNumber(0, LIMIT_MAX),
  max_active_automations: wholeNumber(0, LIMIT_MAX),
  storage_mb: wholeNumber(0, LIMIT_MAX),
  api_access: isBoolean,
  is_public: isBoolean,
}

/** The id from the URL. Anything no plan can have is not found. */
export function parsePlanId(id: string): string {
  if (!PLAN_ID.test(id)) throw new NotFoundError()
  return id
}

/** The request body of `PATCH /api/admin/plans/[id]`, checked. */
export function parsePlanPatch(body: unknown): Record<string, unknown> {
  return parsePatch(body, PLAN_RULES)
}

export async function listPlans(_admin: PlatformAdmin) {
  const { data, error } = await supabaseAdmin()
    .from('plans')
    .select(
      'id, name, price_monthly_paise, price_yearly_paise, max_users, max_contacts, max_broadcast_recipients, broadcast_quota_period, max_active_automations, storage_mb, api_access, is_public, sort_order, razorpay_plan_id_monthly, razorpay_plan_id_yearly, created_at, updated_at',
    )
    .order('sort_order', { ascending: true })
  if (error) throw failure('plans read', error)
  return data
}

export async function updatePlan(
  admin: PlatformAdmin,
  id: string,
  patch: Record<string, unknown>,
  meta: RequestMeta,
): Promise<void> {
  // The plan of the platform's own organization stays unlimited.
  if (id === 'internal') throw new OrganizationError('internal_plan')

  const { error } = await supabaseAdmin().rpc('admin_update_plan', {
    p_admin_user_id: admin.userId,
    p_plan_id: id,
    p_patch: patch,
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (error) throw refusal('admin_update_plan', error)
}

// ---------- activity log ----------

const AUDIT_PAGE = 50
const ACTION = /^[a-z_.]{1,60}$/
const AUDIT_ID = /^\d{1,18}$/

/** Where a request came from is recorded, never sent back. */
function withoutRequestMeta(details: unknown): unknown {
  if (typeof details !== 'object' || !details || Array.isArray(details)) return details
  // A status change keeps both inside `details` (migration 081).
  return Object.fromEntries(
    Object.entries(details).filter(([key]) => key !== 'ip' && key !== 'user_agent'),
  )
}

const unique = (values: (string | null)[]) => [
  ...new Set(values.filter((value): value is string => value !== null)),
]

/** The activity log, newest first. */
export async function listAuditLog(
  _admin: PlatformAdmin,
  { accountId, action, cursor }: { accountId?: string; action?: string; cursor?: string },
) {
  const account = accountId?.toLowerCase()
  if (account !== undefined && !UUID.test(account)) {
    throw new OrganizationError('invalid', ['account_id'])
  }
  if (action !== undefined && !ACTION.test(action)) {
    throw new OrganizationError('invalid', ['action'])
  }
  const after = cursor ? readCursor(cursor, AUDIT_ID) : null
  const db = supabaseAdmin()

  let query = db
    .from('platform_audit_log')
    .select('id, created_at, actor, admin_user_id, account_id, action, details')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(AUDIT_PAGE + 1)
  if (account) query = query.eq('account_id', account)
  if (action) query = query.eq('action', action)
  if (after) {
    const at = `"${after.createdAt}"`
    query = query.or(`created_at.lt.${at},and(created_at.eq.${at},id.lt.${after.id})`)
  }
  const { data, error } = await query
  if (error) throw failure('platform_audit_log read', error)

  const rows = data.slice(0, AUDIT_PAGE)
  const adminIds = unique(rows.map((row) => row.admin_user_id))
  const accountIds = unique(rows.map((row) => row.account_id))

  const emails = new Map<string, string>()
  if (adminIds.length > 0) {
    const admins = await db
      .from('platform_admins')
      .select('user_id, email')
      .in('user_id', adminIds)
    if (admins.error) throw failure('platform_admins read', admins.error)
    for (const { user_id, email } of admins.data) emails.set(user_id, email)
  }
  // The log outlives its organizations, so some have no name any more.
  const names = new Map<string, string>()
  if (accountIds.length > 0) {
    const accounts = await db.from('accounts').select('id, name').in('id', accountIds)
    if (accounts.error) throw failure('accounts read', accounts.error)
    for (const { id, name } of accounts.data) names.set(id, name)
  }

  const last = rows.at(-1)
  return {
    items: rows.map((row) => ({
      id: row.id,
      created_at: row.created_at,
      actor: row.actor,
      admin_email: emails.get(row.admin_user_id) ?? null,
      account_id: row.account_id,
      account_name: names.get(row.account_id) ?? null,
      action: row.action,
      details: withoutRequestMeta(row.details),
    })),
    next_cursor:
      data.length > AUDIT_PAGE && last
        ? writeCursor(last.created_at, String(last.id))
        : null,
  }
}

// ---------- settings ----------

const nonEmptyUpTo =
  (max: number): Check =>
  (value) =>
    value !== '' && textUpTo(max)(value)

const SETTINGS_RULES: Record<string, Check> = {
  seller_name: textUpTo(200),
  // An address may run over several lines.
  seller_address: (value) =>
    typeof value === 'string' &&
    value.length <= 500 &&
    !hasControlCharacter(value.replace(/[\r\n]/g, '')),
  seller_state_code: orNull(matching(/^[0-9]{2}$/)),
  gst_registered: isBoolean,
  seller_gstin: orNull(matching(/^[0-9]{2}[A-Z0-9]{13}$/)),
  gst_rate_bp: wholeNumber(0, 10000),
  sac_code: orNull(textUpTo(20)),
  invoice_prefix: matching(/^[A-Za-z0-9-]{1,10}$/),
  support_email: orNull((value) => matching(EMAIL)(value) && nonEmptyUpTo(254)(value)),
  new_orgs_paused: isBoolean,
}

/** The request body of `PATCH /api/admin/settings`, checked. */
export function parseSettingsPatch(body: unknown): Record<string, unknown> {
  const patch = parsePatch(body, SETTINGS_RULES)
  if (patch.gst_registered === true && patch.seller_gstin === null) {
    throw new OrganizationError('invalid', ['seller_gstin'])
  }
  return patch
}

export async function getSettings(_admin: PlatformAdmin) {
  const { data, error } = await supabaseAdmin()
    .from('platform_settings')
    .select(
      'seller_name, seller_address, seller_state_code, gst_registered, seller_gstin, gst_rate_bp, sac_code, invoice_prefix, support_email, new_orgs_paused, updated_at',
    )
    .maybeSingle()
  if (error || !data) throw failure('platform_settings read', error)
  return data
}

export async function updateSettings(
  admin: PlatformAdmin,
  patch: Record<string, unknown>,
  meta: RequestMeta,
): Promise<void> {
  const { error } = await supabaseAdmin().rpc('admin_update_settings', {
    p_admin_user_id: admin.userId,
    p_patch: patch,
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (error) throw refusal('admin_update_settings', error)
}
