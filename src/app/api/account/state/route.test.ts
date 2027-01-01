import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  status: 'active',
  accountError: false,
  planError: false,
  eqs: [] as [string, string, unknown][],
}))

const row = () => ({
  id: 'acct-1',
  name: 'Acme',
  status: h.status,
  plan_id: 'trial',
  trial_ends_at: null,
  grace_ends_at: null,
  current_period_end: null,
  suspended_reason: null,
  limit_overrides: {},
})

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
    from: (table: string) => {
      let columns = ''
      const chain = {
        select: (value: string) => {
          columns = value
          return chain
        },
        eq: (column: string, value: unknown) => {
          h.eqs.push([table, column, value])
          return chain
        },
        maybeSingle: async () => {
          if (table === 'profiles') {
            return { data: { account_id: 'acct-1', account_role: 'viewer' }, error: null }
          }
          if (table === 'plans') {
            return h.planError
              ? { data: null, error: { code: 'XX000', message: 'secret detail' } }
              : {
                  data: {
                    id: 'trial',
                    name: 'Trial',
                    max_users: 8,
                    max_contacts: 10,
                    max_broadcast_recipients: 100,
                    max_active_automations: 25,
                    storage_mb: 1024,
                    api_access: true,
                  },
                  error: null,
                }
          }
          // The first accounts read is the caller's context; the route's own
          // read asks for the plan.
          return h.accountError && columns.includes('plan_id')
            ? { data: null, error: { code: 'XX000', message: 'secret detail' } }
            : { data: row(), error: null }
        },
      }
      return chain
    },
  }),
}))

const { GET } = await import('./route')

beforeEach(() => {
  h.user = { id: 'user-1' }
  h.status = 'active'
  h.accountError = false
  h.planError = false
  h.eqs = []
})

describe('GET /api/account/state', () => {
  it.each([
    'created',
    'pending',
    'trial',
    'active',
    'past_due',
    'suspended',
    'cancelled',
  ])('answers %s with the status itself', async (status) => {
    h.status = status

    const response = await GET()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status,
      plan: { id: 'trial', name: 'Trial' },
      limits: { max_users: 8 },
    })
    // Only the caller's own account is read.
    expect(h.eqs.filter(([table]) => table === 'accounts')).toEqual([
      ['accounts', 'id', 'acct-1'],
      ['accounts', 'id', 'acct-1'],
    ])
  })

  it('answers 401 when signed out', async () => {
    h.user = null

    expect((await GET()).status).toBe(401)
  })

  it.each(['accountError', 'planError'] as const)(
    'answers a generic 500 on %s',
    async (failure) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      h[failure] = true

      const response = await GET()

      expect(response.status).toBe(500)
      expect(JSON.stringify(await response.json())).not.toContain('secret detail')
    },
  )
})
