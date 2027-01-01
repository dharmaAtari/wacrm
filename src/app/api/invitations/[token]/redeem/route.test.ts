import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  error: null as { code: string; message: string; hint?: string | null } | null,
  admin: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: h.admin }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    rpc: async () => ({ data: h.error ? null : 'acc-1', error: h.error }),
  }),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  getClientIp: () => '127.0.0.1',
  rateLimitResponse: () => Response.json({}, { status: 429 }),
  RATE_LIMITS: { invitationRedeem: { limit: 30, windowMs: 60_000 } },
}))

import {
  limitError,
  otherCheckError,
} from '@/lib/account-state/limit-db.test-helper'
import { POST } from './route'

const redeem = () =>
  POST(new Request('http://localhost/api/invitations/t/redeem', { method: 'POST' }), {
    params: Promise.resolve({ token: 't' }),
  })

beforeEach(() => {
  h.error = null
})

describe('POST /api/invitations/[token]/redeem', () => {
  it('answers 403 account_suspended when the inviting account is not writable', async () => {
    h.error = { code: '42501', message: 'account_not_writable' }
    const res = await redeem()
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'account_suspended' })
  })

  it('still answers 401 for any other 42501', async () => {
    h.error = { code: '42501', message: 'Unauthorized' }
    expect((await redeem()).status).toBe(401)
  })

  // The person redeeming is not a member: they learn no number of that
  // organization.
  it('answers 402 plan_limit_users without the numbers of the organization', async () => {
    h.error = limitError('plan_limit_users')
    const res = await redeem()
    expect(res.status).toBe(402)
    const body = await res.json()
    expect(body).toMatchObject({ code: 'plan_limit_users', limit: null, used: null })
    expect(body.error).toMatch(/seat/i)
    expect(body.error).not.toMatch(/invitation|\d/i)
    expect(h.admin).not.toHaveBeenCalled()
  })

  it('answers 500 for an unrelated check violation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.error = otherCheckError as never
    expect((await redeem()).status).toBe(500)
  })

  it('redeems when the database allows it', async () => {
    expect(await (await redeem()).json()).toEqual({ ok: true, accountId: 'acc-1' })
  })
})
