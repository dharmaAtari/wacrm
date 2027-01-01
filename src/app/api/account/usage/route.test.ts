import { beforeEach, describe, expect, it, vi } from 'vitest'

// The usage reads use the service role, so every one of them must carry the
// account of the session, and nothing a request says.

const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  status: 'active',
  planId: 'growth',
  period: 'month',
  limits: {} as Record<string, number | null>,
  limitError: null as { message: string } | null,
  storage: 2097152 as number | null,
  apiAccess: true as boolean | null,
  filters: [] as { table: string; column: string; value: unknown }[],
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({
          data:
            table === 'profiles'
              ? { account_id: 'acc-1', account_role: 'viewer' }
              : { id: 'acc-1', name: 'Acme', status: h.status },
          error: null,
        }),
      }
      return chain
    },
  }),
}))

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const single: Record<string, unknown> = {
        accounts: {
          plans: { id: h.planId, name: 'Plan name', broadcast_quota_period: h.period },
        },
        account_usage: { contacts_count: 40 },
        usage_counters: { value: 70 },
      }
      const counts: Record<string, number> = { profiles: 3, automations: 2, flows: 1 }
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          h.filters.push({ table, column, value })
          return chain
        },
        maybeSingle: async () => ({ data: single[table] ?? null, error: null }),
        then: (resolve: (r: unknown) => unknown) =>
          resolve({ count: counts[table] ?? 0, error: null }),
      }
      return chain
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args })
      if (name === 'account_storage_bytes') return { data: h.storage, error: null }
      if (name === 'account_has_api_access') return { data: h.apiAccess, error: null }
      return { data: h.limits[args.p_key as string], error: h.limitError }
    },
  }),
}))

import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'
import { GET } from './route'

const get = (query = '') =>
  (GET as (request: Request) => Promise<Response>)(
    new Request(`http://localhost/api/account/usage${query}`),
  )

const MAX = 2147483647
const allLimits = (value: number | null) => ({
  max_users: value,
  max_contacts: value,
  max_broadcast_recipients: value,
  max_active_automations: value,
  storage_mb: value,
})

beforeEach(() => {
  __resetRateLimitForTests()
  h.user = { id: 'user-1' }
  h.status = 'active'
  h.planId = 'growth'
  h.period = 'month'
  h.limits = {
    max_users: 8,
    max_contacts: 100,
    max_broadcast_recipients: 500,
    max_active_automations: 25,
    storage_mb: 1024,
  }
  h.limitError = null
  h.storage = 2097152
  h.apiAccess = true
  h.filters = []
  h.rpcCalls = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('GET /api/account/usage', () => {
  it('answers any member with the usage and limits of their account', async () => {
    const res = await get()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      plan: { id: 'growth', name: 'Plan name' },
      users: { used: 3, limit: 8 },
      contacts: { used: 40, limit: 100 },
      active_automations: { used: 3, limit: 25 },
      broadcast_recipients: { used: 70, limit: 500, period: 'month' },
      storage_bytes: { used: 2097152, limit: 1024 * 1048576 },
      api_access: true,
    })
  })

  it('answers 429 over the limit and reads nothing with the service role', async () => {
    for (let i = 0; i < RATE_LIMITS.accountUsage.limit; i++) {
      expect((await get()).status).toBe(200)
    }
    h.filters = []
    h.rpcCalls = []

    const res = await get()

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBeTruthy()
    expect(h.filters).toEqual([])
    expect(h.rpcCalls).toEqual([])

    // One member's spending does not lock out another.
    h.user = { id: 'user-2' }
    expect((await get()).status).toBe(200)
  })

  it('reads only the session account, whatever the query string says', async () => {
    await get('?account_id=acc-2')

    const owned = h.filters.filter((f) => f.column === 'account_id' || f.table === 'accounts')
    expect(new Set(owned.map((f) => f.value))).toEqual(new Set(['acc-1']))
    for (const table of ['profiles', 'account_usage', 'automations', 'flows', 'usage_counters']) {
      expect(h.filters).toContainEqual({ table, column: 'account_id', value: 'acc-1' })
    }
    expect(h.rpcCalls.length).toBe(7)
    for (const call of h.rpcCalls) expect(call.args.p_account_id).toBe('acc-1')
  })

  it('refuses a caller who is not signed in and reads nothing', async () => {
    h.user = null

    const res = await get()

    expect(res.status).toBe(401)
    expect(h.filters).toEqual([])
    expect(h.rpcCalls).toEqual([])
  })

  it.each([
    ['suspended', 200],
    ['cancelled', 403],
  ] as const)('treats a %s account like the other read routes', async (status, code) => {
    h.status = status

    expect((await get()).status).toBe(code)
  })

  it('counts a lifetime quota in the fixed period', async () => {
    h.period = 'lifetime'

    const body = await (await get()).json()

    expect(body.broadcast_recipients.period).toBe('lifetime')
    expect(h.filters).toContainEqual({
      table: 'usage_counters',
      column: 'period_start',
      value: '2000-01-01',
    })
  })

  it('shows the internal plan maximum as unlimited', async () => {
    h.planId = 'internal'
    h.limits = allLimits(MAX)

    const body = await (await get()).json()

    expect(body.users.limit).toBeNull()
    expect(body.contacts.limit).toBeNull()
    expect(body.active_automations.limit).toBeNull()
    expect(body.broadcast_recipients.limit).toBeNull()
    expect(body.storage_bytes.limit).toBeNull()
  })

  it.each([
    ['a limit that cannot be told', () => (h.limits.max_contacts = null)],
    ['a failed limit read', () => (h.limitError = { message: 'boom' })],
    ['unknown storage use', () => (h.storage = null)],
    ['unknown API access', () => (h.apiAccess = null)],
  ])('answers a generic 500 for %s', async (_name, arrange) => {
    arrange()

    const res = await get()

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: expect.any(String) })
  })
})
