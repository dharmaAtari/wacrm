// ============================================================
// Who may use /admin and /api/admin (docs/decisions/0004).
//
// Server-only. Every admin page and route calls `requirePlatformAdmin`
// itself; src/guards/ fails one that does not. The caller comes from
// verified token claims (`getClaims`, never `getSession`), and the admin
// row is read with the service role for that subject only.
//
// Neither error is known to `toErrorResponse`: an admin route answers
// `status` (and `code`) itself, and an admin page turns NotFoundError
// into `notFound()`.
// ============================================================

import type { JwtPayload } from '@supabase/supabase-js'

import { getT } from '@/lib/i18n/translate'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

/** How long after entering a code the caller still counts as two-factor. */
const TOTP_MAX_AGE_SECONDS = 12 * 60 * 60

export type PlatformAdminRole = 'owner' | 'support'

export interface PlatformAdmin {
  userId: string
  email: string
  role: PlatformAdminRole
}

/** Not a platform admin: answered as if there were nothing here. */
export class NotFoundError extends Error {
  readonly status = 404 as const
  constructor() {
    super(getT('Api')('common.notFound'))
    this.name = 'NotFoundError'
  }
}

/** A platform admin who has to enter a two-factor code (again). */
export class MfaRequiredError extends Error {
  readonly status = 401 as const
  readonly code = 'mfa_required' as const
  constructor() {
    super(getT('LibErrors.auth')('unauthorized'))
    this.name = 'MfaRequiredError'
  }
}

/** The signed-in caller's enabled admin row; refuses everyone else. */
async function currentAdmin(): Promise<{ admin: PlatformAdmin; claims: JwtPayload }> {
  const supabase = await createClient()
  const { data, error } = await supabase.auth.getClaims()
  const claims = data?.claims
  if (error || !claims?.sub) throw new NotFoundError()

  const { data: row, error: lookupError } = await supabaseAdmin()
    .from('platform_admins')
    .select('email, role, disabled_at')
    .eq('user_id', claims.sub)
    .maybeSingle()
  if (lookupError) {
    console.error('[platform-admin] lookup failed:', lookupError.code)
    throw new NotFoundError()
  }
  // Only an explicit null says the admin is enabled.
  if (!row || row.disabled_at !== null || (row.role !== 'owner' && row.role !== 'support')) {
    throw new NotFoundError()
  }

  return { admin: { userId: claims.sub, email: row.email, role: row.role }, claims }
}

/** Whether a code was entered, on this session, recently enough. */
function hasRecentTotp({ aal, amr }: JwtPayload): boolean {
  if (aal !== 'aal2') return false
  // An `amr` of plain strings carries no time, so it does not count.
  const entered = (amr ?? []).flatMap((entry) =>
    typeof entry !== 'string' && entry.method === 'totp' && Number.isFinite(entry.timestamp)
      ? [entry.timestamp]
      : [],
  )
  return entered.some((at) => Date.now() / 1000 - at <= TOTP_MAX_AGE_SECONDS)
}

/**
 * The platform admin making this request, with two-factor. Throws
 * `NotFoundError` for anyone else, or for `support` when the owner is
 * asked for, and `MfaRequiredError` when the code is missing or old.
 */
export async function requirePlatformAdmin(options?: { role?: 'owner' }): Promise<PlatformAdmin> {
  const { admin, claims } = await currentAdmin()
  if (options?.role === 'owner' && admin.role !== 'owner') throw new NotFoundError()
  if (!hasRecentTotp(claims)) throw new MfaRequiredError()
  return admin
}

/**
 * An enabled platform admin, with or without two-factor. Only for the page
 * where two-factor is set up and entered: src/app/admin/mfa/.
 */
export async function requirePlatformAdminEnrolment(): Promise<{ userId: string; email: string }> {
  const { admin } = await currentAdmin()
  return { userId: admin.userId, email: admin.email }
}
