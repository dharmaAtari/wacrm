// ============================================================
// Organizations, as a platform admin lists and creates them
// (docs/SAAS_ARCHITECTURE.md 8.1 and 9.1, decision 0004).
//
// Server-only. Every caller has passed `requirePlatformAdmin` and hands the
// admin in. The service-role client is shared, so only `auth.admin.*`,
// `resetPasswordForEmail`, table reads and rpc are used on it: nothing here
// may create a session. No email address, link or error text is logged.
// ============================================================

import type { User } from '@supabase/supabase-js'

import { NotFoundError, type PlatformAdmin } from '@/lib/auth/platform-admin'
import { hasControlCharacter } from '@/lib/errors'
import { supabaseAdmin } from '@/lib/supabase/admin'

import { siteOrigin, type RequestMeta } from './request'

const STATUSES = {
  invalid: 422,
  email_in_use: 409,
  slug_taken: 409,
  slug_reserved: 422,
  new_orgs_paused: 409,
  invalid_transition: 409,
  account_belongs_to_platform_admin: 409,
  owner_already_active: 409,
  not_provisioned: 409,
  internal_plan: 422,
} as const

export type OrganizationErrorCode = keyof typeof STATUSES

/** A refusal the admin can act on. */
export class OrganizationError extends Error {
  readonly status: number
  constructor(
    readonly code: OrganizationErrorCode,
    /** For `invalid`: the request fields that failed. */
    readonly fields?: string[],
  ) {
    super(code)
    this.name = 'OrganizationError'
    this.status = STATUSES[code]
  }
}

export interface CreateOrganizationInput {
  name: string
  slug: string
  ownerName: string
  ownerEmail: string
  planId: string
  trialDays: number
}

// The same rule as the `accounts_slug_format` constraint.
export const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The request body of `POST /api/admin/organizations`, checked. */
export function parseCreateOrganization(body: unknown): CreateOrganizationInput {
  const raw = (typeof body === 'object' && body ? body : {}) as Record<string, unknown>
  const fields: string[] = []

  const text = (
    field: string,
    max: number,
    valid: (value: string) => boolean = () => true,
    value = raw[field],
  ) => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed || trimmed.length > max || hasControlCharacter(trimmed) || !valid(trimmed)) {
      fields.push(field)
    }
    return trimmed
  }

  const input = {
    name: text('name', 100),
    slug: text('slug', 40, (slug) => SLUG.test(slug)),
    ownerName: text('owner_name', 100),
    ownerEmail: text('owner_email', 254, (email) => EMAIL.test(email)).toLowerCase(),
    planId: text('plan_id', 100, undefined, raw.plan_id ?? 'trial'),
    trialDays: (raw.trial_days ?? 14) as number,
  }
  if (!Number.isInteger(input.trialDays) || input.trialDays < 0 || input.trialDays > 90) {
    fields.push('trial_days')
  }
  if (fields.length > 0) throw new OrganizationError('invalid', fields)
  return input
}

/** A failed call, by its code only: the text can quote an email address. */
export function failure(what: string, error: { code?: string } | null): Error {
  const message = `${what} failed: ${error?.code ?? 'no code'}`
  console.error('[admin]', message)
  return new Error(message)
}

type Client = ReturnType<typeof supabaseAdmin>

/** The login that already has this email address, if there is one. */
async function findLogin(db: Client, email: string): Promise<User | null> {
  // The admin API has no lookup by email, and a login whose sign-up trigger
  // failed has no profile to find it by.
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 })
    if (error) throw failure('listUsers', error)
    if (data.users.length === 0) break
    const found = data.users.find((user) => user.email?.toLowerCase() === email)
    if (found) return found
  }
  return null
}

/**
 * The id of a login an earlier admin attempt left behind, or a refusal. It
 * must carry the admin stamp, never have signed in, and own nothing in use.
 * Anything that cannot be read is a refusal too.
 */
async function adoptableLogin(db: Client, email: string): Promise<string> {
  const user = await findLogin(db, email)
  if (!user?.app_metadata?.provisioned_by_admin || user.last_sign_in_at) {
    throw new OrganizationError('email_in_use')
  }

  const { data: account, error } = await db
    .from('accounts')
    .select('id, status')
    .eq('owner_user_id', user.id)
    .maybeSingle()
  if (error) throw failure('accounts read', error)
  // No organization: the sign-up trigger failed, and provisioning repairs it.
  if (!account) return user.id
  if (account.status !== 'pending') throw new OrganizationError('email_in_use')

  // The options are written out each time: the guard for admin code reads them.
  const used = await Promise.all([
    db
      .from('profiles')
      .select('user_id', { count: 'exact', head: true })
      .eq('account_id', account.id)
      .neq('user_id', user.id),
    db.from('contacts').select('id', { count: 'exact', head: true }).eq('account_id', account.id),
    db
      .from('whatsapp_config')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', account.id),
  ])
  for (const { count, error: countError } of used) {
    if (countError) throw failure('count', countError)
    if (count !== 0) throw new OrganizationError('email_in_use')
  }
  return user.id
}

/** What `admin_provision_account` refused, as the admin is told it. */
function provisionRefusal(error: { code?: string; message?: string }): Error {
  if (error.code === '23505' && error.message?.includes('accounts_slug_key')) {
    return new OrganizationError('slug_taken')
  }
  switch (error.message) {
    case 'slug_reserved':
    case 'new_orgs_paused':
      return new OrganizationError(error.message)
    case 'owner_is_platform_admin':
    case 'owner_in_other_account':
    case 'account_already_provisioned':
      return new OrganizationError('email_in_use')
    case 'not_platform_admin':
      return new NotFoundError()
    default:
      return failure('admin_provision_account', error)
  }
}

/**
 * Takes back a login this request made. It is deleted only when the database
 * says it is provably unused; otherwise it is kept and this throws.
 */
async function removeNewLogin(db: Client, userId: string): Promise<void> {
  const { data, error } = await db.rpc('discard_empty_pending_account', {
    p_owner_user_id: userId,
  })
  if (error || data !== true) throw failure('discard_empty_pending_account', error)

  const { error: deleteError } = await db.auth.admin.deleteUser(userId)
  // A login left behind is adopted by the next attempt.
  if (deleteError) console.error('[admin] login not deleted:', deleteError.code)
}

export async function sendSetupEmail(db: Client, email: string): Promise<boolean> {
  const origin = siteOrigin()
  try {
    const { error } = await db.auth.resetPasswordForEmail(email, {
      redirectTo: origin ? `${origin}/auth/callback?next=/reset-password` : undefined,
    })
    if (error) console.error('[admin] setup email not sent:', error.code)
    return !error
  } catch {
    console.error('[admin] setup email not sent')
    return false
  }
}

export async function createOrganization(
  admin: PlatformAdmin,
  input: CreateOrganizationInput,
  meta: RequestMeta,
): Promise<{ id: string; slug: string; status: 'created'; setupEmailSent: boolean }> {
  const db = supabaseAdmin()

  const { data: plan, error: planError } = await db
    .from('plans')
    .select('id')
    .eq('id', input.planId)
    .maybeSingle()
  if (planError) throw failure('plans read', planError)
  if (!plan) throw new OrganizationError('invalid', ['plan_id'])

  const { data: signUp, error: signUpError } = await db.auth.admin.createUser({
    email: input.ownerEmail,
    email_confirm: true,
    user_metadata: { full_name: input.ownerName },
    app_metadata: { provisioned_by_admin: admin.userId },
  })
  const registered =
    signUpError?.code === 'email_exists' || signUpError?.code === 'user_already_exists'
  if (signUpError && !registered) throw failure('createUser', signUpError)

  // Only a login made here may ever be deleted here.
  const madeNow = !registered
  const userId = registered ? await adoptableLogin(db, input.ownerEmail) : signUp.user?.id
  if (!userId) throw failure('createUser', null)

  const { data: accountId, error } = await db.rpc('admin_provision_account', {
    p_admin_user_id: admin.userId,
    p_owner_user_id: userId,
    p_owner_name: input.ownerName,
    p_owner_email: input.ownerEmail,
    p_name: input.name,
    p_slug: input.slug,
    p_plan_id: input.planId,
    p_trial_days: input.trialDays,
    p_ip: meta.ip,
    p_user_agent: meta.userAgent,
  })
  if (error) {
    if (madeNow) await removeNewLogin(db, userId)
    throw provisionRefusal(error)
  }

  return {
    id: accountId as string,
    slug: input.slug,
    status: 'created',
    setupEmailSent: await sendSetupEmail(db, input.ownerEmail),
  }
}

export interface OrganizationListItem {
  id: string
  name: string
  slug: string
  status: string
  planId: string
  ownerEmail: string | null
  createdAt: string
  trialEndsAt: string | null
}

const PAGE_SIZE = 50
const SEARCH_MAX = 100
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** Whether `text` is a timestamp on a day that exists, not 30 February. */
export function isTimestamp(text: string): boolean {
  if (!TIMESTAMP.test(text) || Number.isNaN(Date.parse(text))) return false
  // `Date.parse` moves a day past the end of its month into the next one.
  const day = text.slice(0, 10)
  const parsed = Date.parse(`${day}T00:00:00Z`)
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().startsWith(day)
}

/** The last row of a page, as base64url. Both parts are plain ASCII. */
export function writeCursor(createdAt: string, id: string): string {
  return btoa(`${createdAt}|${id}`).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Where the page after `cursor` starts. Both parts go into a filter. */
export function readCursor(cursor: string, idShape: RegExp): { createdAt: string; id: string } {
  let text = ''
  try {
    text = atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))
  } catch {
    // Not base64: refused below.
  }
  const [createdAt = '', id = '', extra] = text.split('|')
  if (extra !== undefined || !isTimestamp(createdAt) || !idShape.test(id)) {
    throw new OrganizationError('invalid', ['cursor'])
  }
  return { createdAt, id }
}

/** `search` as a quoted "contains" pattern that cannot end the filter. */
function containsPattern(search: string): string {
  // `*` is PostgREST's other spelling of `%`.
  const like = search.slice(0, SEARCH_MAX).replaceAll('*', '').replace(/[\\%_]/g, '\\$&')
  return `"%${like.replace(/[\\"]/g, '\\$&')}%"`
}

// The values of `account_status_enum`.
export const ACCOUNT_STATUSES = [
  'created',
  'pending',
  'trial',
  'active',
  'past_due',
  'suspended',
  'cancelled',
]
const PLAN_ID_MAX = 100

/** Every organization, newest first. */
export async function listOrganizations(
  // Not read: asking for it keeps this behind requirePlatformAdmin.
  _admin: PlatformAdmin,
  {
    search,
    cursor,
    status,
    plan,
  }: { search?: string; cursor?: string; status?: string; plan?: string },
): Promise<{ items: OrganizationListItem[]; nextCursor: string | null }> {
  if (status !== undefined && !ACCOUNT_STATUSES.includes(status)) {
    throw new OrganizationError('invalid', ['status'])
  }
  if (plan !== undefined && (!plan || plan.length > PLAN_ID_MAX)) {
    throw new OrganizationError('invalid', ['plan'])
  }
  const after = cursor ? readCursor(cursor, UUID) : null
  const db = supabaseAdmin()

  let query = db
    .from('accounts')
    .select('id, name, slug, status, plan_id, owner_user_id, created_at, trial_ends_at')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(PAGE_SIZE + 1)
  if (status) query = query.eq('status', status)
  if (plan) query = query.eq('plan_id', plan)
  if (search?.trim()) {
    const pattern = containsPattern(search.trim())
    query = query.or(`name.ilike.${pattern},slug.ilike.${pattern}`)
  }
  if (after) {
    const at = `"${after.createdAt}"`
    query = query.or(`created_at.lt.${at},and(created_at.eq.${at},id.lt.${after.id})`)
  }
  const { data, error } = await query
  if (error) throw failure('accounts read', error)

  const rows = data.slice(0, PAGE_SIZE)
  const emails = new Map<string, string>()
  if (rows.length > 0) {
    const owners = await db
      .from('profiles')
      .select('user_id, email')
      .in('user_id', rows.map((row) => row.owner_user_id))
    if (owners.error) throw failure('profiles read', owners.error)
    for (const { user_id, email } of owners.data) emails.set(user_id, email)
  }

  const last = rows.at(-1)
  return {
    items: rows.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      planId: row.plan_id,
      ownerEmail: emails.get(row.owner_user_id) ?? null,
      createdAt: row.created_at,
      trialEndsAt: row.trial_ends_at,
    })),
    nextCursor:
      data.length > PAGE_SIZE && last
        ? writeCursor(last.created_at, last.id)
        : null,
  }
}
