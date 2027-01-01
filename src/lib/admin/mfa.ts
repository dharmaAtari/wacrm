// What /admin/mfa shows, and how a factor is set up. Runs in the browser with
// the signed-in admin's own session: GoTrue decides what that session may do.

export interface Factor {
  id: string
  factor_type: string
  status: string
  created_at: string
}

export type MfaState =
  | { kind: 'enrol' }
  | { kind: 'code'; factors: Factor[] }
  | { kind: 'verified'; factors: Factor[] }

/** The part of `supabase.auth.mfa` used here. */
export interface MfaClient {
  listFactors(): Promise<{ data: { all: Factor[] } | null; error: unknown }>
  unenroll(params: { factorId: string }): Promise<{ error: unknown }>
  enroll(params: { factorType: 'totp'; friendlyName: string; issuer: string }): Promise<{
    data: { id: string; totp: { qr_code: string; secret: string } } | null
    error: unknown
  }>
}

/** `fresh` is the server's answer: a code entered recently on this session. */
export function chooseMfaState(factors: Factor[], fresh: boolean): MfaState {
  const verified = factors
    .filter((factor) => factor.factor_type === 'totp' && factor.status === 'verified')
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
  if (verified.length === 0) return { kind: 'enrol' }
  return { kind: fresh ? 'verified' : 'code', factors: verified }
}

export async function listFactors(mfa: MfaClient): Promise<Factor[]> {
  const { data, error } = await mfa.listFactors()
  if (error || !data) throw error ?? new Error('listFactors failed')
  return data.all
}

/** A new unverified factor, after removing any left unfinished before. */
export async function startEnrolment(
  mfa: MfaClient,
): Promise<{ factorId: string; qrCode: string; secret: string }> {
  for (const factor of await listFactors(mfa)) {
    if (factor.factor_type !== 'totp' || factor.status === 'verified') continue
    const { error } = await mfa.unenroll({ factorId: factor.id })
    if (error) throw error
  }
  const { data, error } = await mfa.enroll({
    factorType: 'totp',
    // Must differ from every other factor of the login.
    friendlyName: `admin-${Date.now()}`,
    issuer: 'Fgito WACRM',
  })
  if (error || !data) throw error ?? new Error('enroll failed')
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret }
}
