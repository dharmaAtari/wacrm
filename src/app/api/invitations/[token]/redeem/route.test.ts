import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  error: null as { code: string; message: string; hint?: string | null } | null,
  admin: null as unknown,
}))

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.admin }))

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
  fakeLimitDb,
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

  it('answers 402 plan_limit_users when the organization has no free seat', async () => {
    const db = fakeLimitDb({ limit: 3, members: 3, inviteAccountId: 'acc-9' })
    h.admin = db
    h.error = limitError('plan_limit_users')
    const res = await redeem()
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ code: 'plan_limit_users', limit: 3, used: 3 })
    expect(db.rpcCalls[0].args).toMatchObject({ p_account_id: 'acc-9' })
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
