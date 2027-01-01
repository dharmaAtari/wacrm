// The three routes under /api/admin/organizations/[id], with the real admin
// check and the real server code over mocked Supabase clients.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  claims: null as unknown,
  adminRow: null as unknown,
  results: {} as Record<string, unknown>,
  queries: [] as { table: string; calls: unknown[][] }[],
  rpc: vi.fn(),
  getUserById: vi.fn(),
  resetPasswordForEmail: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getClaims: async () => ({ data: { claims: db.claims }, error: null }) },
  }),
}))

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const query = { table, calls: [] as unknown[][] }
      db.queries.push(query)
      const answer = () => (table === 'platform_admins' ? db.adminRow : db.results[table])
      const builder: Record<string, unknown> = {
        then: (resolve: (value: unknown) => void) => resolve(answer()),
        maybeSingle: async () => answer(),
      }
      for (const method of ['select', 'eq']) {
        builder[method] = (...args: unknown[]) => {
          query.calls.push([method, ...args])
          return builder
        }
      }
      return builder
    },
    rpc: db.rpc,
    auth: {
      admin: { getUserById: db.getUserById },
      resetPasswordForEmail: db.resetPasswordForEmail,
    },
  }),
}))

import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'

import { POST as resend } from './resend-setup/route'
import { GET, PATCH } from './route'
import { POST as setStatus } from './status/route'

const SITE = 'https://app.example.com'
const ID = '11111111-1111-4111-8111-11111111111a'
const LOGIN_EMAIL = 'asha@acme.test'

const context = (id = ID) => ({ params: Promise.resolve({ id }) })
const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`${SITE}/api/admin/organizations/${ID}`, {
    method,
    headers: { origin: SITE, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const read = (id?: string) => GET(request('GET'), context(id))
const patch = (body: unknown = { name: 'New' }, headers?: Record<string, string>, id?: string) =>
  PATCH(request('PATCH', body, headers), context(id))
const status = (
  body: unknown = { to: 'active' },
  headers?: Record<string, string>,
  id?: string,
) => setStatus(request('POST', body, headers), context(id))
const send = (body: unknown = {}, headers?: Record<string, string>, id?: string) =>
  resend(request('POST', body, headers), context(id))

type Call = (
  body?: unknown,
  headers?: Record<string, string>,
  id?: string,
) => Promise<Response>

const CHANGES: [string, Call][] = [
  ['PATCH', patch],
  ['status', status],
  ['resend-setup', send],
]
const ALL: [string, Call][] = [['GET', (_body, _headers, id) => read(id)], ...CHANGES]

const ACCOUNT = {
  id: ID,
  name: 'Acme',
  slug: 'acme',
  status: 'created',
  plan_id: 'starter',
  trial_days: 14,
  trial_ends_at: null,
  current_period_end: null,
  grace_ends_at: null,
  suspended_at: null,
  suspended_reason: null,
  cancelled_at: null,
  delete_after: null,
  created_at: '2027-01-01T00:00:00+00:00',
}
const PLAN = {
  id: 'starter',
  name: 'Starter',
  max_users: 3,
  max_contacts: 1000,
  max_active_automations: 5,
}

const result = (table: string, value: object) => {
  db.results[table] = { data: null, error: null, ...value }
}
const adminRole = (role: 'owner' | 'support') => {
  db.adminRow = { data: { email: 'admin@example.com', role, disabled_at: null }, error: null }
}
const owner = (overrides: object = {}) =>
  db.getUserById.mockResolvedValue({
    data: { user: { id: 'user-1', email: LOGIN_EMAIL, last_sign_in_at: null, ...overrides } },
    error: null,
  })
const rpcFails = (message: string, code = '22023') =>
  db.rpc.mockResolvedValue({ data: null, error: { code, message } })
const accountQueries = () => db.queries.filter((q) => q.table !== 'platform_admins')

let logged: string

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
  vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
  __resetRateLimitForTests()
  db.claims = {
    sub: 'admin-1',
    aal: 'aal2',
    amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }],
  }
  adminRole('owner')
  db.results = {}
  db.queries = []
  result('accounts', { data: { ...ACCOUNT, owner_user_id: 'user-1' } })
  result('plans', { data: PLAN })
  result('profiles', { count: 2, data: [{ email: 'edited@evil.test' }] })
  result('contacts', { count: 40 })
  result('automations', { count: 3 })
  result('whatsapp_config', { count: 1 })
  owner()
  db.rpc.mockResolvedValue({ data: 'active', error: null })
  db.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null })
  logged = ''
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    logged += JSON.stringify(args)
  })
})

afterEach(() => {
  expect(logged).not.toContain(LOGIN_EMAIL)
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const nothingDone = () => {
  expect(accountQueries()).toEqual([])
  expect(db.rpc).not.toHaveBeenCalled()
  expect(db.getUserById).not.toHaveBeenCalled()
  expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
}

describe('who may call', () => {
  it.each(ALL)(
    'answers 404 to a non-admin on %s and does nothing more',
    async (_, call) => {
      db.adminRow = { data: null, error: null }

      expect((await call()).status).toBe(404)
      nothingDone()
    },
  )

  it.each(CHANGES)('answers 404 to a support admin on %s', async (_, call) => {
    adminRole('support')

    expect((await call()).status).toBe(404)
    nothingDone()
  })

  it('lets a support admin read', async () => {
    adminRole('support')

    expect((await read()).status).toBe(200)
  })

  it.each(CHANGES)('refuses %s from another origin or with none', async (_, call) => {
    for (const origin of ['https://evil.example.com', '']) {
      const response = await call(undefined, { origin })

      expect(response.status, origin).toBe(403)
    }
    nothingDone()
  })

  it.each(ALL)(
    'answers 404 to a malformed id on %s',
    async (_, call) => {
      expect((await call(undefined, undefined, 'nope')).status).toBe(404)
      nothingDone()
    },
  )

  it.each(CHANGES)('limits each admin on %s', async (_, call) => {
    // A malformed id stays clear of the per-organization limit.
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i += 1) {
      await call(undefined, undefined, 'nope')
    }

    expect((await call()).status).toBe(429)
    nothingDone()
  })
})

describe('GET [id]', () => {
  it('returns the organization, its plan, usage and the login email', async () => {
    owner({ last_sign_in_at: '2027-01-01T10:00:00Z' })

    const response = await read()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      account: ACCOUNT,
      plan: PLAN,
      usage: { users: 2, contacts: 40, automations: 3, whatsapp_connected: true },
      owner: { email: LOGIN_EMAIL, last_sign_in_at: '2027-01-01T10:00:00Z' },
    })
    expect(db.getUserById).toHaveBeenCalledWith('user-1')
  })

  it('only counts content tables, inside this organization', async () => {
    await read()

    for (const table of ['contacts', 'automations', 'whatsapp_config']) {
      const queries = db.queries.filter((q) => q.table === table)
      expect(queries, table).toHaveLength(1)
      expect(queries[0].calls[0][2], table).toEqual({ count: 'exact', head: true })
      expect(queries[0].calls, table).toContainEqual(['eq', 'account_id', ID])
    }
    for (const table of ['profiles', 'accounts']) {
      const [query, ...others] = db.queries.filter((q) => q.table === table)
      expect(others, table).toEqual([])
      expect(query.calls, table).toContainEqual([
        'eq',
        table === 'accounts' ? 'id' : 'account_id',
        ID,
      ])
    }
    expect(db.queries.find((q) => q.table === 'whatsapp_config')?.calls).toContainEqual([
      'eq',
      'status',
      'connected',
    ])
    expect(db.queries.map((q) => q.table).sort()).toEqual([
      'accounts',
      'automations',
      'contacts',
      'plans',
      'platform_admins',
      'profiles',
      'whatsapp_config',
    ])
  })

  it('says WhatsApp is not connected when there is no connected row', async () => {
    result('whatsapp_config', { count: 0 })

    expect((await (await read()).json()).usage.whatsapp_connected).toBe(false)
  })

  it('answers 404 for an organization there is none of', async () => {
    result('accounts', { data: null })

    expect((await read()).status).toBe(404)
  })

  it('answers a generic 500 when a count fails', async () => {
    result('contacts', { count: null, error: { code: 'XX000', message: 'boom' } })

    const response = await read()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('boom')
  })
})

describe('PATCH [id]', () => {
  it('changes the organization through admin_update_account', async () => {
    const ends = new Date(Date.now() + 7 * 86_400_000).toISOString()

    const response = await patch(
      { name: ' New ', slug: 'new-slug', plan_id: 'starter', trial_ends_at: ends },
      { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(db.rpc).toHaveBeenCalledWith('admin_update_account', {
      p_admin_user_id: 'admin-1',
      p_account_id: ID,
      p_patch: { name: 'New', slug: 'new-slug', plan_id: 'starter', trial_ends_at: ends },
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
  })

  it.each([
    ['status', { status: 'active' }],
    ['features', { features: {} }],
    ['limit_overrides', { limit_overrides: {} }],
    ['an allowed key with another', { name: 'New', status: 'active' }],
    ['no key', {}],
    ['a list', []],
    ['a past trial end', { trial_ends_at: '2020-01-01T00:00:00Z' }],
    ['a trial end over a year away', { trial_ends_at: '2999-01-01T00:00:00Z' }],
    ['a trial end that is no time', { trial_ends_at: 'tomorrow' }],
    ['an empty name', { name: ' ' }],
    ['a control character', { name: 'a\u0000b' }],
    ['a bad slug', { slug: 'No Good' }],
    ['a null plan', { plan_id: null }],
  ])('refuses %s with 422 and changes nothing', async (_, body) => {
    const response = await patch(body)

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('refuses a plan that does not exist', async () => {
    result('plans', { data: null })

    const response = await patch({ plan_id: 'gone' })

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ fields: ['plan_id'] })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it.each([
    [409, 'slug_taken', 'duplicate key value violates unique constraint "accounts_slug_key"', '23505'],
    [422, 'slug_reserved', 'slug_reserved', '22023'],
    [404, 'not_found', 'account_not_found', 'P0002'],
    [404, 'not_found', 'not_platform_admin', '42501'],
  ])('answers %i %s', async (expected, code, message, sqlstate) => {
    rpcFails(message, sqlstate)

    const response = await patch({ slug: 'acme-2' })

    expect(response.status).toBe(expected)
    expect(await response.json()).toMatchObject({ code })
  })

  it('answers a generic 500 for any other database error', async () => {
    rpcFails(`boom ${LOGIN_EMAIL}`, 'XX000')

    const response = await patch()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('boom')
  })
})

describe('POST [id]/status', () => {
  it.each([
    [{ to: 'trial' }, null],
    [{ to: 'active' }, null],
    [{ to: 'suspended', reason: 'policy' }, 'policy'],
    [{ to: 'suspended', reason: 'non_payment' }, 'non_payment'],
    [{ to: 'suspended', reason: 'requested' }, 'requested'],
    [{ to: 'cancelled', reason: 'policy' }, 'policy'],
    [{ to: 'cancelled', reason: 'requested' }, 'requested'],
  ])('sets %j', async (body, reason) => {
    db.rpc.mockResolvedValue({ data: body.to, error: null })

    const response = await status(body, { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: body.to })
    expect(db.rpc).toHaveBeenCalledWith('admin_set_account_status', {
      p_admin_user_id: 'admin-1',
      p_account_id: ID,
      p_to: body.to,
      p_reason: reason,
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
  })

  it.each([
    [{ to: 'suspended' }],
    [{ to: 'cancelled' }],
    [{ to: 'cancelled', reason: 'non_payment' }],
    [{ to: 'suspended', reason: 'because' }],
    [{ to: 'active', reason: 'requested' }],
    [{ to: 'trial', reason: 'policy' }],
    [{ to: 'past_due' }],
    [{ to: 'pending' }],
    [{ to: 'active', extra: 1 }],
    [{}],
    [null],
  ])('refuses %j with 422', async (body) => {
    const response = await status(body)

    expect(response.status).toBe(422)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it.each([
    [409, 'invalid_transition', 'invalid_transition: created to cancelled'],
    [409, 'account_belongs_to_platform_admin', 'account_belongs_to_platform_admin'],
    [404, 'not_found', 'account_not_found'],
  ])('answers %i %s', async (expected, code, message) => {
    rpcFails(message)

    const response = await status()
    const body = await response.json()

    expect(response.status).toBe(expected)
    expect(body.code).toBe(code)
    expect(body.error).not.toContain('Api.')
  })
})

describe('POST [id]/resend-setup', () => {
  it('records the action, then sends the email to the login address', async () => {
    const response = await send({}, { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: true })
    expect(db.rpc).toHaveBeenCalledWith('admin_record_action', {
      p_admin_user_id: 'admin-1',
      p_account_id: ID,
      p_action: 'org.resend_setup',
      p_details: {},
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
    expect(db.resetPasswordForEmail).toHaveBeenCalledWith(LOGIN_EMAIL, expect.anything())
    const accounts = db.queries.filter((q) => q.table === 'accounts')
    expect(accounts).toHaveLength(1)
    expect(accounts[0].calls).toContainEqual(['eq', 'id', ID])
    expect(db.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      db.resetPasswordForEmail.mock.invocationCallOrder[0],
    )
  })

  const neither = () => {
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
  }

  it('refuses when the owner has signed in', async () => {
    owner({ last_sign_in_at: '2027-01-01T10:00:00Z' })

    const response = await send()

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'owner_already_active' })
    neither()
  })

  it('refuses a pending organization', async () => {
    result('accounts', { data: { status: 'pending', owner_user_id: 'user-1' } })

    const response = await send()

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'not_provisioned' })
    neither()
  })

  it('answers 404 for an organization there is none of', async () => {
    result('accounts', { data: null })

    expect((await send()).status).toBe(404)
    neither()
  })

  it('refuses when the login cannot be read', async () => {
    db.getUserById.mockResolvedValue({ data: { user: null }, error: { code: 'x' } })

    expect((await send()).status).toBe(500)
    neither()
  })

  it('refuses a body with anything in it', async () => {
    expect((await send({ email: 'other@evil.test' })).status).toBe(422)
    neither()
  })

  it('sends no email when the audit row cannot be written', async () => {
    rpcFails('boom', 'XX000')

    expect((await send()).status).toBe(500)
    expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
  })

  it('answers 502 email_failed when the email does not go', async () => {
    db.resetPasswordForEmail.mockResolvedValue({ error: { code: 'x', message: LOGIN_EMAIL } })

    const response = await send()

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: 'email_failed' })
  })

  it('allows three an hour for one organization, however its id is written', async () => {
    for (let i = 0; i < 3; i += 1) expect((await send()).status).toBe(200)
    db.resetPasswordForEmail.mockClear()

    expect((await send({}, undefined, ID.toUpperCase())).status).toBe(429)
    expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
    expect((await send({}, undefined, ID.replace('a', 'b'))).status).toBe(200)
  })
})
