// ============================================================
// One organization, as a platform admin reads and changes it
// (docs/SAAS_ARCHITECTURE.md 7.1 and 8.1, decisions 0004 and 0005).
//
// Server-only, under the same rules as `organizations.ts`: every caller has
// passed `requirePlatformAdmin`, changes go through the `admin_*`
// functions, and no email address or error text is logged.
// ============================================================

import { NotFoundError, type PlatformAdmin } from '@/lib/auth/platform-admin'
import { hasControlCharacter } from '@/lib/errors'
import { supabaseAdmin } from '@/lib/supabase/admin'

import {
  failure,
  OrganizationError,
  sendSetupEmail,
  SLUG,
  TIMESTAMP,
  UUID,
} from './organizations'
import type { RequestMeta } from './request'

const NAME_MAX = 100
const TRIAL_END_MAX_MS = 365 * 24 * 60 * 60 * 1000

/** The id from the URL, lower-cased. Anything else is not found. */
export function parseOrganizationId(id: string): string {
  const lower = id.toLowerCase()
  if (!UUID.test(lower)) throw new NotFoundError()
  return lower
}

const asObject = (body: unknown): Record<string, unknown> => {
  if (typeof body !== 'object' || !body || Array.isArray(body)) {
    throw new OrganizationError('invalid')
  }
  return body as Record<string, unknown>
}

export interface OrganizationPatch {
  name?: string
  slug?: string
  plan_id?: string
  trial_ends_at?: string
}

/** The request body of `PATCH /api/admin/organizations/[id]`, checked. */
export function parseOrganizationPatch(body: unknown, now = Date.now()): OrganizationPatch {
  const entries = Object.entries(asObject(body))
  if (entries.length === 0) throw new OrganizationError('invalid')

  const patch: OrganizationPatch = {}
  const fields: string[] = []
  for (const [key, value] of entries) {
    const text = typeof value === 'string' ? value.trim() : ''
    const usable = text !== '' && text.length <= NAME_MAX && !hasControlCharacter(text)
    switch (key) {
      case 'name':
      case 'plan_id':
        if (usable) patch[key] = text
        else fields.push(key)
        break
      case 'slug':
        if (SLUG.test(text)) patch.slug = text
        else fields.push(key)
        break
      case 'trial_ends_at': {
        const at = TIMESTAMP.test(text) ? Date.parse(text) : NaN
        // Written out again: the database refuses a day such as 30 February.
        if (at > now && at <= now + TRIAL_END_MAX_MS) patch.trial_ends_at = new Date(at).toISOString()
        else fields.push(key)
        break
      }
      default:
        // Nothing else is changed here, whatever the database would take.
        throw new OrganizationError('invalid')
    }
  }
  if (fields.length > 0) throw new OrganizationError('invalid', fields)
  return patch
}

// Which reasons each target status takes; none means a reason is refused.
const REASONS: Record<string, readonly string[]> = {
  trial: [],
  active: [],
  suspended: ['policy', 'non_payment', 'requested'],
  cancelled: ['policy', 'requested'],
}

export interface StatusChange {
  to: string
  reason: string | null
}

/** The request body of `POST /api/admin/organizations/[id]/status`, checked. */
export function parseStatusChange(body: unknown): StatusChange {
  const { to, reason, ...rest } = asObject(body)
  if (Object.keys(rest).length > 0) throw new OrganizationError('invalid')
  if (typeof to !== 'string' || !Object.hasOwn(REASONS, to)) {
    throw new OrganizationError('invalid', ['to'])
  }
  const allowed = REASONS[to]
  if (allowed.length === 0) {
    if (reason !== undefined) throw new OrganizationError('invalid', ['reason'])
    return { to, reason: null }
  }
  if (typeof reason !== 'string' || !allowed.includes(reason)) {
    throw new OrganizationError('invalid', ['reason'])
  }
  return { to, reason }
}

/** The body of a request that takes nothing. */
export function parseEmptyBody(body: unknown): void {
  if (Object.keys(asObject(body)).length > 0) throw new OrganizationError('invalid')
}

/** What an `admin_*` function refused, as the admin is told it. */
function refusal(what: string, error: { code?: string; message?: string }): Error {
  if (error.code === '23505' && error.message?.includes('accounts_slug_key')) {
    return new OrganizationError('slug_taken')
  }
  // Some messages carry detail after a colon.
  const name = error.message?.split(':')[0]
  switch (name) {
    case 'slug_reserved':
    case 'invalid_transition':
    case 'account_belongs_to_platform_admin':
      return new OrganizationError(name)
    case 'account_not_found':
    case 'not_platform_admin':
      return new NotFoundError()
    default:
      return failure(what, error)
  }
}

type Client = ReturnType<typeof supabaseAdmin>

/** The owner's login. Its address, never the one on the editable profile. */
async function ownerLogin(db: Client, userId: string) {
  const { data, error } = await db.auth.admin.getUserById(userId)
  if (error || !data.user) throw failure('getUserById', error)
  return data.user
}

/** How many rows a `head` count found. A count that cannot be read is an error. */
function counted(result: { count: number | null; error: { code?: string } | null }): number {
  if (result.error || result.count === null) throw failure('count', result.error)
  return result.count
}

export async function getOrganization(
  // Not read: asking for it keeps this behind requirePlatformAdmin.
  _admin: PlatformAdmin,
  id: string,
) {
  const db = supabaseAdmin()

  const { data: row, error } = await db
    .from('accounts')
    .select(
      'id, name, slug, status, plan_id, owner_user_id, trial_days, trial_ends_at, current_period_end, grace_ends_at, suspended_at, suspended_reason, cancelled_at, delete_after, created_at',
    )
    .eq('id', id)
    .maybeSingle()
  if (error) throw failure('accounts read', error)
  if (!row) throw new NotFoundError()
  const { owner_user_id: ownerId, ...account } = row

  const { data: plan, error: planError } = await db
    .from('plans')
    .select('id, name, max_users, max_contacts, max_active_automations')
    .eq('id', account.plan_id)
    .maybeSingle()
  if (planError || !plan) throw failure('plans read', planError)

  // The options are written out each time: the guard for admin code reads them.
  const [users, contacts, automations, whatsapp] = await Promise.all([
    db.from('profiles').select('user_id', { count: 'exact', head: true }).eq('account_id', id),
    db.from('contacts').select('id', { count: 'exact', head: true }).eq('account_id', id),
    db.from('automations').select('id', { count: 'exact', head: true }).eq('account_id', id),
    db
      .from('whatsapp_config')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', id)
      .eq('status', 'connected'),
  ])
  const usage = {
    users: counted(users),
    contacts: counted(contacts),
    automations: counted(automations),
    whatsapp_connected: counted(whatsapp) > 0,
  }

  const login = await ownerLogin(db, ownerId)
  return {
    account,
    plan,
    usage,
    owner: { email: login.email ?? null, last_sign_in_at: login.last_sign_in_at ?? null },
  }
}

export async function updateOrganization(
  admin: PlatformAdmin,
  id: string,
  patch: OrganizationPatch,
  meta: RequestMeta,
): Promise<void> {
  const db = supabaseAdmin()

  if (patch.plan_id !== undefined) {
    const { data: plan, error } = await db
      .from('plans')
      .select('id')
      .eq('id', patch.plan_id)
      .maybeSingle()
    if (error) throw failure('plans read', error)
    if (!plan) throw new OrganizationError('invalid', ['plan_id'])
  }

  const { error } = await db.rpc('admin_update_account', {
    p_admin_user_id: admin.userId,
    p_account_id: id,
    p_patch: patch,
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (error) throw refusal('admin_update_account', error)
}

/** The status the organization is in afterwards. */
export async function setOrganizationStatus(
  admin: PlatformAdmin,
  id: string,
  { to, reason }: StatusChange,
  meta: RequestMeta,
): Promise<string> {
  const { data, error } = await supabaseAdmin().rpc('admin_set_account_status', {
    p_admin_user_id: admin.userId,
    p_account_id: id,
    p_to: to,
    p_reason: reason,
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (error) throw refusal('admin_set_account_status', error)
  return data as string
}

/**
 * Sends the setup email again to an owner who has never signed in. Returns
 * whether it went. The audit row is written first: no row, no email.
 */
export async function resendSetupEmail(
  admin: PlatformAdmin,
  id: string,
  meta: RequestMeta,
): Promise<boolean> {
  const db = supabaseAdmin()

  const { data: account, error } = await db
    .from('accounts')
    .select('status, owner_user_id')
    .eq('id', id)
    .maybeSingle()
  if (error) throw failure('accounts read', error)
  if (!account) throw new NotFoundError()

  const login = await ownerLogin(db, account.owner_user_id)
  if (login.last_sign_in_at) throw new OrganizationError('owner_already_active')
  if (account.status === 'pending') throw new OrganizationError('not_provisioned')
  if (!login.email) throw failure('getUserById', null)

  const { error: auditError } = await db.rpc('admin_record_action', {
    p_admin_user_id: admin.userId,
    p_account_id: id,
    p_action: 'org.resend_setup',
    p_details: {},
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (auditError) throw refusal('admin_record_action', auditError)

  return sendSetupEmail(db, login.email)
}
