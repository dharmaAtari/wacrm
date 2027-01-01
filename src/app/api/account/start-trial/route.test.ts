import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'

// The real role checks run; only the database is replaced, so no trial is
// started and no audit row is written anywhere.
const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  role: 'owner',
  status: 'created',
  rpcResult: { data: 'trial', error: null } as {
    data: string | null
    error: { code: string; message: string } | null
  },
  rpcCalls: [] as unknown[][],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
    rpc: async (...args: unknown[]) => {
      h.rpcCalls.push(args)
      return h.rpcResult
    },
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({
          data:
            table === 'profiles'
              ? { account_id: 'acct-1', account_role: h.role }
              : { id: 'acct-1', name: 'Acme', status: h.status },
          error: null,
        }),
      }
      return chain
    },
  }),
}))

const { POST } = await import('./route')

beforeEach(() => {
  __resetRateLimitForTests()
  h.user = { id: 'user-1' }
  h.role = 'owner'
  h.status = 'created'
  h.rpcResult = { data: 'trial', error: null }
  h.rpcCalls = []
})

describe('POST /api/account/start-trial', () => {
  it('starts the trial for the owner of a created account, as the caller', async () => {
    const response = await POST()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'trial' })
    // No argument: the database takes the account from the session.
    expect(h.rpcCalls).toEqual([['start_trial_if_created']])
  })

  it.each(['admin', 'agent', 'viewer'])('refuses a %s and calls nothing', async (role) => {
    h.role = role

    const response = await POST()

    expect(response.status).toBe(403)
    expect(h.rpcCalls).toEqual([])
  })

  it('refuses a signed-out caller', async () => {
    h.user = null

    expect((await POST()).status).toBe(401)
    expect(h.rpcCalls).toEqual([])
  })

  it('returns the unchanged status of a pending account', async () => {
    h.status = 'pending'
    h.rpcResult = { data: 'pending', error: null }

    const response = await POST()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'pending' })
  })

  it('refuses a cancelled account', async () => {
    h.status = 'cancelled'

    expect((await POST()).status).toBe(403)
    expect(h.rpcCalls).toEqual([])
  })

  it('refuses when the database finds no account the caller owns', async () => {
    h.rpcResult = { data: null, error: null }

    expect((await POST()).status).toBe(403)
  })

  it('answers a generic 500 when the database fails, and logs no message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpcResult = { data: null, error: { code: 'XX000', message: 'secret detail' } }

    const response = await POST()

    expect(response.status).toBe(500)
    expect(JSON.stringify(await response.json())).not.toContain('secret detail')
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret detail')
    log.mockRestore()
  })

  it('is rate limited per user', async () => {
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) await POST()
    h.rpcCalls = []

    expect((await POST()).status).toBe(429)
    expect(h.rpcCalls).toEqual([])
  })
})
