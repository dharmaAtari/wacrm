import { describe, expect, it, vi } from 'vitest'

import { chooseMfaState, startEnrolment, type MfaClient } from './mfa'

const factor = (id: string, status: 'verified' | 'unverified', created = '2027-01-01T00:00:00Z') => ({
  id,
  factor_type: 'totp',
  status,
  created_at: created,
})

describe('chooseMfaState', () => {
  it('enrols when there is no factor', () => {
    expect(chooseMfaState([], false)).toEqual({ kind: 'enrol' })
  })

  it('enrols when only an unfinished factor is left over', () => {
    expect(chooseMfaState([factor('a', 'unverified')], false)).toEqual({ kind: 'enrol' })
  })

  it('enrols, never claims verified, with no factor on a fresh session', () => {
    expect(chooseMfaState([], true)).toEqual({ kind: 'enrol' })
  })

  it('asks for a code when a factor exists and the code is not fresh', () => {
    const state = chooseMfaState(
      [factor('b', 'verified', '2027-01-02T00:00:00Z'), factor('x', 'unverified'), factor('a', 'verified')],
      false,
    )
    expect(state.kind).toBe('code')
    // Oldest first, so "authenticator 1" stays the same one.
    expect(state.kind === 'code' && state.factors.map((f) => f.id)).toEqual(['a', 'b'])
  })

  it('is verified when a factor exists and the code is fresh', () => {
    expect(chooseMfaState([factor('a', 'verified')], true)).toMatchObject({ kind: 'verified' })
  })
})

function client(factors: ReturnType<typeof factor>[]) {
  const calls: string[] = []
  const mfa = {
    listFactors: vi.fn(async () => ({ data: { all: factors }, error: null })),
    unenroll: vi.fn(async ({ factorId }: { factorId: string }) => {
      calls.push(`unenroll:${factorId}`)
      return { data: {}, error: null as { message: string } | null }
    }),
    enroll: vi.fn(async () => {
      calls.push('enroll')
      return {
        data: { id: 'new', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: 'ABC' } },
        error: null,
      }
    }),
  }
  return { mfa: mfa as unknown as MfaClient, spies: mfa, calls }
}

describe('startEnrolment', () => {
  it('removes unfinished factors before enrolling and keeps verified ones', async () => {
    const { mfa, calls } = client([factor('ok', 'verified'), factor('left', 'unverified')])
    await expect(startEnrolment(mfa)).resolves.toEqual({
      factorId: 'new',
      qrCode: 'data:image/svg+xml;utf-8,<svg/>',
      secret: 'ABC',
    })
    expect(calls).toEqual(['unenroll:left', 'enroll'])
  })

  it('does not enrol when a leftover cannot be removed', async () => {
    const { mfa, spies } = client([factor('left', 'unverified')])
    spies.unenroll.mockResolvedValueOnce({ data: {}, error: { message: 'no' } })
    await expect(startEnrolment(mfa)).rejects.toBeTruthy()
    expect(spies.enroll).not.toHaveBeenCalled()
  })
})
