import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  inserts: 0,
  admin: null as unknown,
}))

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.admin }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(),
  toErrorResponse: vi.fn(),
  requireWritable: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: {
      from: () => ({
        insert: () => {
          h.inserts += 1
          return {
            select: () => ({ single: async () => ({ data: { id: 'inv-1' }, error: null }) }),
          }
        },
      }),
    },
  }),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}))

import { fakeLimitDb } from '@/lib/account-state/limit-db.test-helper'
import { POST } from './route'

const invite = () =>
  POST(
    new Request('http://localhost/api/account/invitations', {
      method: 'POST',
      // A body account id must never be used.
      body: JSON.stringify({ role: 'agent', account_id: 'acc-2' }),
    }),
  )

beforeEach(() => {
  h.inserts = 0
})

describe('POST /api/account/invitations and the seat limit', () => {
  it('answers 402 when members plus open invitations reach the limit', async () => {
    const db = fakeLimitDb({ limit: 5, members: 3, invitations: 2 })
    h.admin = db
    const res = await invite()
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ code: 'plan_limit_users', limit: 5, used: 5 })
    expect(h.inserts).toBe(0)
    expect(db.rpcCalls[0].args).toMatchObject({ p_account_id: 'acc-1' })
    expect(db.calls.filter((c) => c.column === 'account_id').map((c) => c.value))
      .toEqual(['acc-1', 'acc-1'])
  })

  it('creates the invitation while a seat is free', async () => {
    h.admin = fakeLimitDb({ limit: 5, members: 3, invitations: 1 })
    expect((await invite()).status).toBe(201)
    expect(h.inserts).toBe(1)
  })

  it('creates nothing when the limit cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.admin = fakeLimitDb({ limit: null, members: 1 })
    expect((await invite()).status).toBe(500)
    expect(h.inserts).toBe(0)
  })
})
