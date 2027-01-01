import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getClaims = vi.hoisted(() => vi.fn())
const lookup = vi.hoisted(() => vi.fn())
const from = vi.hoisted(() => vi.fn())
const eq = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getClaims } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => ({ from }) }))

import {
  MfaRequiredError,
  NotFoundError,
  requirePlatformAdmin,
  requirePlatformAdminEnrolment,
} from './platform-admin'

const USER = '11111111-1111-1111-1111-111111111111'
const NOW = new Date('2027-01-01T12:00:00Z')
const HOUR = 60 * 60
const ago = (seconds: number) => NOW.getTime() / 1000 - seconds

const ROW = { email: 'admin@example.com', role: 'owner', disabled_at: null as string | null }
const ADMIN = { userId: USER, email: ROW.email, role: 'owner' }

function session(claims: Record<string, unknown> = {}) {
  getClaims.mockResolvedValue({
    data: {
      claims: {
        sub: USER,
        aal: 'aal2',
        amr: [{ method: 'totp', timestamp: ago(HOUR) }],
        ...claims,
      },
    },
    error: null,
  })
}

const row = (data: unknown, error: unknown = null) => lookup.mockResolvedValue({ data, error })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  from.mockImplementation(() => ({
    select: () => ({
      eq: (column: string, value: string) => {
        eq(column, value)
        return { maybeSingle: lookup }
      },
    }),
  }))
  session()
  row(ROW)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('requirePlatformAdmin', () => {
  it('refuses with 404 when there is no session, and looks nothing up', async () => {
    getClaims.mockResolvedValue({ data: null, error: null })

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
    expect(from).not.toHaveBeenCalled()
  })

  it('refuses a token that does not verify, even if claims came with the error', async () => {
    getClaims.mockResolvedValue({
      data: { claims: { sub: USER, aal: 'aal2' } },
      error: new Error('bad signature'),
    })

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
    expect(from).not.toHaveBeenCalled()
  })

  it('refuses claims with no subject', async () => {
    session({ sub: undefined })

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
    expect(from).not.toHaveBeenCalled()
  })

  it('refuses with 404 a caller who is not in the table', async () => {
    row(null)

    await expect(requirePlatformAdmin()).rejects.toMatchObject({ status: 404 })
    expect(from).toHaveBeenCalledWith('platform_admins')
    expect(eq).toHaveBeenCalledWith('user_id', USER)
  })

  it('tells a non-admin without two-factor nothing but 404', async () => {
    session({ aal: 'aal1', amr: [] })
    row(null)

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
  })

  it('refuses with 404 a disabled admin, or a row that does not say', async () => {
    for (const disabled_at of ['2027-01-01T00:00:00Z', undefined]) {
      row({ ...ROW, disabled_at })

      await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
    }
  })

  it('refuses with 404 a role it does not know', async () => {
    row({ ...ROW, role: 'auditor' })

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
  })

  it('refuses support with 404 on an owner-only call, and lets them make others', async () => {
    row({ ...ROW, role: 'support' })

    await expect(requirePlatformAdmin({ role: 'owner' })).rejects.toThrow(NotFoundError)
    await expect(requirePlatformAdmin()).resolves.toEqual({ ...ADMIN, role: 'support' })
  })

  it('asks for two-factor at aal1', async () => {
    session({ aal: 'aal1' })

    await expect(requirePlatformAdmin()).rejects.toThrow(MfaRequiredError)
    await expect(requirePlatformAdmin()).rejects.toMatchObject({
      status: 401,
      code: 'mfa_required',
    })
  })

  it('asks for two-factor again when the code was entered 13 hours ago', async () => {
    session({ amr: [{ method: 'totp', timestamp: ago(13 * HOUR) }] })

    await expect(requirePlatformAdmin()).rejects.toThrow(MfaRequiredError)
  })

  it('allows exactly 12 hours and not a second more', async () => {
    session({ amr: [{ method: 'totp', timestamp: ago(12 * HOUR) }] })
    await expect(requirePlatformAdmin()).resolves.toEqual(ADMIN)

    session({ amr: [{ method: 'totp', timestamp: ago(12 * HOUR + 1) }] })
    await expect(requirePlatformAdmin()).rejects.toThrow(MfaRequiredError)
  })

  it('refuses aal2 with no dated totp entry', async () => {
    for (const amr of [
      undefined,
      [],
      ['totp'],
      [{ method: 'password', timestamp: ago(0) }],
      [{ method: 'totp' }],
      [{ method: 'totp', timestamp: 'now' }],
    ]) {
      session({ amr })

      await expect(requirePlatformAdmin(), JSON.stringify(amr)).rejects.toThrow(MfaRequiredError)
    }
  })

  it('goes by the newest totp entry', async () => {
    session({
      amr: [
        { method: 'totp', timestamp: ago(20 * HOUR) },
        { method: 'totp', timestamp: ago(HOUR) },
        { method: 'password', timestamp: ago(30 * HOUR) },
      ],
    })

    await expect(requirePlatformAdmin({ role: 'owner' })).resolves.toEqual(ADMIN)
  })

  it('returns the admin at aal2 with a code entered an hour ago', async () => {
    await expect(requirePlatformAdmin()).resolves.toEqual(ADMIN)
  })

  it('refuses when the lookup fails, and logs the code only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    row(ROW, { code: 'PGRST000', message: 'row of admin@example.com' })

    await expect(requirePlatformAdmin()).rejects.toThrow(NotFoundError)
    expect(log).toHaveBeenCalledWith('[platform-admin] lookup failed:', 'PGRST000')
  })
})

describe('requirePlatformAdminEnrolment', () => {
  it('passes an admin at aal1', async () => {
    session({ aal: 'aal1', amr: [] })

    await expect(requirePlatformAdminEnrolment()).resolves.toEqual({
      userId: USER,
      email: ROW.email,
    })
  })

  it('refuses a non-admin, a disabled admin and a visitor', async () => {
    for (const data of [null, { ...ROW, disabled_at: '2027-01-01T00:00:00Z' }]) {
      row(data)

      await expect(requirePlatformAdminEnrolment()).rejects.toThrow(NotFoundError)
    }
    getClaims.mockResolvedValue({ data: null, error: null })
    await expect(requirePlatformAdminEnrolment()).rejects.toThrow(NotFoundError)
  })
})
