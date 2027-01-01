// The overview, plans, activity log and settings routes under /api/admin, with
// the real admin check and the real server code over mocked Supabase clients.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Query {
  table: string
  calls: unknown[][]
}

const db = vi.hoisted(() => ({
  claims: null as unknown,
  adminRow: null as unknown,
  answer: (() => null) as (query: Query) => unknown,
  queries: [] as Query[],
  rpc: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getClaims: async () => ({ data: { claims: db.claims }, error: null }) },
  }),
}))

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const query: Query = { table, calls: [] }
      db.queries.push(query)
      // The admin check reads one row by user_id; everything else is data.
      const answer = () =>
        table === 'platform_admins' && query.calls.some(([m, column]) => m === 'eq' && column === 'user_id')
          ? db.adminRow
          : db.answer(query)
      const builder: Record<string, unknown> = {
        then: (resolve: (value: unknown) => void) => resolve(answer()),
        maybeSingle: async () => answer(),
      }
      for (const method of ['select', 'eq', 'in', 'gte', 'lte', 'or', 'order', 'limit']) {
        builder[method] = (...args: unknown[]) => {
          query.calls.push([method, ...args])
          return builder
        }
      }
      return builder
    },
    rpc: db.rpc,
  }),
}))

import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'

import { GET as audit } from './audit/route'
import { GET as overview } from './overview/route'
import { PATCH as patchPlanRoute } from './plans/[id]/route'
import { GET as plans } from './plans/route'
import { GET as readSettings, PATCH as patchSettingsRoute } from './settings/route'

const SITE = 'https://app.example.com'
const ACCOUNT_ID = '11111111-1111-4111-8111-11111111111a'
const NOW = Date.parse('2027-01-01T00:00:00Z')

const request = (path: string, method = 'GET', body?: unknown, headers = {}) =>
  new Request(`${SITE}/api/admin/${path}`, {
    method,
    headers: { origin: SITE, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

type Change = (body?: unknown, headers?: Record<string, string>) => Promise<Response>

const patchPlan = (
  body: unknown = { max_users: 5 },
  headers?: Record<string, string>,
  id = 'starter',
) =>
  patchPlanRoute(request(`plans/${id}`, 'PATCH', body, headers), {
    params: Promise.resolve({ id }),
  })
const patchSettings: Change = (body = { seller_name: 'Fgito' }, headers) =>
  patchSettingsRoute(request('settings', 'PATCH', body, headers))
const readAudit = (search = '') => audit(request(`audit${search}`))

const CHANGES: [string, Change][] = [
  ['PATCH plans/[id]', (body, headers) => patchPlan(body, headers)],
  ['PATCH settings', patchSettings],
]
const READS: [string, () => Promise<Response>][] = [
  ['GET overview', () => overview()],
  ['GET plans', () => plans()],
  ['GET audit', () => readAudit()],
  ['GET settings', () => readSettings()],
]
const ALL: [string, () => Promise<Response>][] = [...READS, ...CHANGES.map(
  ([name, call]): [string, () => Promise<Response>] => [name, () => call()],
)]

const ok = (data: unknown) => ({ data, error: null })
const adminRole = (role: 'owner' | 'support') => {
  db.adminRow = ok({ email: 'admin@example.com', role, disabled_at: null })
}
const rpcFails = (message: string, code = '22023') =>
  db.rpc.mockResolvedValue({ data: null, error: { code, message } })
const dataQueries = () =>
  db.queries.filter(
    (q) => !q.calls.some(([m, column]) => m === 'eq' && column === 'user_id'),
  )
const calls = (table: string) => dataQueries().find((q) => q.table === table)?.calls

const auditRow = (id: number, overrides: object = {}) => ({
  id,
  created_at: '2027-01-01T00:00:00.123456+00:00',
  actor: 'admin',
  admin_user_id: 'admin-2',
  account_id: ACCOUNT_ID,
  action: 'org.status',
  details: { from: 'active', to: 'suspended', ip: '203.0.113.7', user_agent: 'Secret Browser' },
  ...overrides,
})

let logged: string

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
  vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
  __resetRateLimitForTests()
  db.claims = { sub: 'admin-1', aal: 'aal2', amr: [{ method: 'totp', timestamp: NOW / 1000 }] }
  adminRole('owner')
  db.queries = []
  db.answer = () => ({ data: [], error: null, count: 0 })
  db.rpc.mockResolvedValue(ok(null))
  logged = ''
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    logged += JSON.stringify(args)
  })
})

afterEach(() => {
  expect(logged).not.toContain('boom')
  vi.useRealTimers()
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const nothingDone = () => {
  expect(dataQueries()).toEqual([])
  expect(db.rpc).not.toHaveBeenCalled()
}

describe('who may call', () => {
  it.each(ALL)('answers 404 to a non-admin on %s and does nothing more', async (_, call) => {
    db.adminRow = ok(null)

    expect((await call()).status).toBe(404)
    nothingDone()
  })

  it.each(CHANGES)('answers 404 to a support admin on %s', async (_, call) => {
    adminRole('support')

    expect((await call()).status).toBe(404)
    nothingDone()
  })

  it.each(READS)('lets a support admin call %s', async (_, call) => {
    adminRole('support')
    db.answer = (query) =>
      query.table === 'platform_settings' ? ok({}) : { data: [], error: null, count: 0 }

    expect((await call()).status).toBe(200)
  })

  it.each(CHANGES)('refuses %s from another origin or with none', async (_, call) => {
    for (const origin of ['https://evil.example.com', '']) {
      expect((await call(undefined, { origin })).status, origin).toBe(403)
    }
    nothingDone()
  })

  it.each(CHANGES)('limits each admin on %s', async (_, call) => {
    // A body that is refused still counts.
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i += 1) await call({})

    expect((await call()).status).toBe(429)
    nothingDone()
  })

  it.each(READS)('answers a generic 500 when %s cannot read', async (_, call) => {
    db.answer = () => ({ data: null, count: null, error: { code: 'XX000', message: 'boom' } })

    const response = await call()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('boom')
  })
})

describe('GET overview', () => {
  const trial = { id: 'a', name: 'Acme', trial_ends_at: '2027-01-03T00:00:00+00:00' }
  const due = { id: 'b', name: 'Beta', grace_ends_at: '2027-01-04T00:00:00+00:00' }
  const isCount = (query: Query) => query.calls[0][2] !== undefined
  const asked = (query: Query) => query.calls.find(([m]) => m === 'eq')?.[2]

  beforeEach(() => {
    db.answer = (query) => {
      if (isCount(query)) {
        return { count: asked(query) === 'trial' ? 4 : 1, error: null }
      }
      return ok(asked(query) === 'trial' ? [trial] : [due])
    }
  })

  it('counts by status and lists what is ending soon', async () => {
    const response = await overview()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      by_status: {
        created: 1,
        pending: 1,
        trial: 4,
        active: 1,
        past_due: 1,
        suspended: 1,
        cancelled: 1,
      },
      trials_ending_7d: [trial],
      past_due: [due],
    })
  })

  it('counts without reading rows, and lists at most 50, soonest first', async () => {
    await overview()

    const queries = dataQueries()
    expect(queries.every((q) => q.table === 'accounts')).toBe(true)
    const counts = queries.filter(isCount)
    expect(counts).toHaveLength(7)
    for (const query of counts) expect(query.calls[0][2]).toEqual({ count: 'exact', head: true })

    const lists = queries.filter((q) => !isCount(q))
    expect(lists.map((q) => q.calls)).toEqual([
      [
        ['select', 'id, name, trial_ends_at'],
        ['eq', 'status', 'trial'],
        ['gte', 'trial_ends_at', '2027-01-01T00:00:00.000Z'],
        ['lte', 'trial_ends_at', '2027-01-08T00:00:00.000Z'],
        ['order', 'trial_ends_at', { ascending: true }],
        ['limit', 50],
      ],
      [
        ['select', 'id, name, grace_ends_at'],
        ['eq', 'status', 'past_due'],
        ['order', 'grace_ends_at', { ascending: true }],
        ['limit', 50],
      ],
    ])
  })
})

describe('GET plans', () => {
  it('returns every plan in its order', async () => {
    const rows = [{ id: 'internal' }, { id: 'starter' }]
    db.answer = () => ok(rows)

    const response = await plans()

    expect(await response.json()).toEqual({ items: rows })
    const [select, ...rest] = calls('plans')!
    expect(String(select[1]).split(', ')).toEqual([
      'id',
      'name',
      'price_monthly_paise',
      'price_yearly_paise',
      'max_users',
      'max_contacts',
      'max_broadcast_recipients',
      'broadcast_quota_period',
      'max_active_automations',
      'storage_mb',
      'api_access',
      'is_public',
      'sort_order',
      'razorpay_plan_id_monthly',
      'razorpay_plan_id_yearly',
      'created_at',
      'updated_at',
    ])
    expect(rest).toEqual([['order', 'sort_order', { ascending: true }]])
  })
})

describe('PATCH plans/[id]', () => {
  it('changes the plan through admin_update_plan', async () => {
    const response = await patchPlan(
      { max_users: 5, api_access: true },
      { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(db.rpc).toHaveBeenCalledWith('admin_update_plan', {
      p_admin_user_id: 'admin-1',
      p_plan_id: 'starter',
      p_patch: { max_users: 5, api_access: true },
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
  })

  it('refuses an unknown key with 422 and no rpc', async () => {
    const response = await patchPlan({ price_monthly_paise: 0 })

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('refuses the internal plan', async () => {
    const response = await patchPlan(undefined, undefined, 'internal')
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body.code).toBe('internal_plan')
    expect(body.error).not.toContain('Api.')
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('tells the admin the same when the database is the one to refuse it', async () => {
    rpcFails('internal_plan_locked', '22023')

    const response = await patchPlan()

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'internal_plan' })
  })

  it('answers 404 for a malformed id', async () => {
    expect((await patchPlan(undefined, undefined, 'No Plan')).status).toBe(404)
    nothingDone()
  })

  it.each([
    [404, 'plan_not_found', 'P0002'],
    [404, 'not_platform_admin', '42501'],
    [500, 'boom', 'XX000'],
  ])('answers %i to %s', async (expected, message, sqlstate) => {
    rpcFails(message, sqlstate)

    const response = await patchPlan()

    expect(response.status).toBe(expected)
    expect(await response.text()).not.toContain('boom')
  })
})

describe('GET audit', () => {
  const rows = (items: object[]) => {
    db.answer = (query) => {
      if (query.table === 'platform_audit_log') return ok(items)
      if (query.table === 'platform_admins') {
        return ok([{ user_id: 'admin-2', email: 'second@example.com' }])
      }
      return ok([{ id: ACCOUNT_ID, name: 'Acme' }])
    }
  }

  it('returns the rows with who and which, and no ip or user agent', async () => {
    rows([
      auditRow(2),
      auditRow(1, {
        actor: 'system',
        admin_user_id: null,
        account_id: null,
        action: 'plan.update',
        details: { plan_id: 'starter' },
      }),
    ])

    const response = await readAudit()
    const text = await response.text()

    expect(response.status).toBe(200)
    for (const hidden of ['203.0.113.7', 'Secret Browser', 'user_agent', '"ip"']) {
      expect(text, hidden).not.toContain(hidden)
    }
    expect(JSON.parse(text)).toEqual({
      items: [
        {
          id: 2,
          created_at: '2027-01-01T00:00:00.123456+00:00',
          actor: 'admin',
          admin_email: 'second@example.com',
          account_id: ACCOUNT_ID,
          account_name: 'Acme',
          action: 'org.status',
          details: { from: 'active', to: 'suspended' },
        },
        {
          id: 1,
          created_at: '2027-01-01T00:00:00.123456+00:00',
          actor: 'system',
          admin_email: null,
          account_id: null,
          account_name: null,
          action: 'plan.update',
          details: { plan_id: 'starter' },
        },
      ],
      next_cursor: null,
    })
    expect(calls('platform_audit_log')).toEqual([
      ['select', 'id, created_at, actor, admin_user_id, account_id, action, details'],
      ['order', 'created_at', { ascending: false }],
      ['order', 'id', { ascending: false }],
      ['limit', 51],
    ])
    expect(calls('accounts')).toContainEqual(['in', 'id', [ACCOUNT_ID]])
    expect(calls('platform_admins')).toContainEqual(['in', 'user_id', ['admin-2']])
  })

  it('filters by organization and action', async () => {
    rows([])

    await readAudit(`?account_id=${ACCOUNT_ID.toUpperCase()}&action=org.status`)

    expect(calls('platform_audit_log')).toContainEqual(['eq', 'account_id', ACCOUNT_ID])
    expect(calls('platform_audit_log')).toContainEqual(['eq', 'action', 'org.status'])
  })

  it('pages 50 at a time with a cursor', async () => {
    rows(Array.from({ length: 51 }, (_, i) => auditRow(100 - i)))

    const first = await (await readAudit()).json()

    expect(first.items).toHaveLength(50)
    expect(first.next_cursor).toMatch(/^[\w-]+$/)

    db.queries = []
    rows([])
    await readAudit(`?cursor=${first.next_cursor}`)

    const at = '"2027-01-01T00:00:00.123456+00:00"'
    expect(calls('platform_audit_log')).toContainEqual([
      'or',
      `created_at.lt.${at},and(created_at.eq.${at},id.lt.51)`,
    ])
  })

  const cursor = (text: string) => `?cursor=${btoa(text)}`

  it.each([
    ['?account_id=nope', 'account_id'],
    ['?account_id=', 'account_id'],
    ['?action=Org.Status', 'action'],
    ['?action=org,status', 'action'],
    [`?action=${'a'.repeat(61)}`, 'action'],
    ['?action=', 'action'],
    ['?cursor=%%%', 'cursor'],
    [cursor('2027-01-01T00:00:00Z|1),id.gt.0'), 'cursor'],
    [cursor('2027-01-01T00:00:00Z|1|2'), 'cursor'],
    [cursor(`2027-01-01T00:00:00Z|${ACCOUNT_ID}`), 'cursor'],
    [cursor('2027-02-30T00:00:00Z|1'), 'cursor'],
    [cursor('yesterday|1'), 'cursor'],
  ])('refuses %s with 422', async (search, field) => {
    const response = await readAudit(search)

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid', fields: [field] })
    nothingDone()
  })
})

describe('settings', () => {
  const SETTINGS = { seller_name: 'Fgito', gst_registered: false }

  it('GET returns every column but id', async () => {
    db.answer = () => ok(SETTINGS)

    const response = await readSettings()

    expect(await response.json()).toEqual(SETTINGS)
    expect(String(calls('platform_settings')![0][1]).split(', ')).toEqual([
      'seller_name',
      'seller_address',
      'seller_state_code',
      'gst_registered',
      'seller_gstin',
      'gst_rate_bp',
      'sac_code',
      'invoice_prefix',
      'support_email',
      'new_orgs_paused',
      'updated_at',
    ])
  })

  it('GET answers a generic 500 when the row is missing', async () => {
    db.answer = () => ok(null)

    expect((await readSettings()).status).toBe(500)
  })

  it('PATCH changes them through admin_update_settings', async () => {
    const response = await patchSettings(
      { new_orgs_paused: true },
      { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(db.rpc).toHaveBeenCalledWith('admin_update_settings', {
      p_admin_user_id: 'admin-1',
      p_patch: { new_orgs_paused: true },
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
  })

  it('PATCH refuses an unknown key with 422 and no rpc', async () => {
    const response = await patchSettings({ id: false })

    expect(response.status).toBe(422)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('PATCH answers 422 when GST is on without a GSTIN', async () => {
    rpcFails(
      'new row for relation "platform_settings" violates check constraint "platform_settings_check"',
      '23514',
    )

    const response = await patchSettings({ gst_registered: true })

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid', fields: ['seller_gstin'] })
  })

  it.each([
    [404, 'not_platform_admin', '42501'],
    [500, 'boom violates check constraint "other"', '23514'],
  ])('PATCH answers %i to %s', async (expected, message, sqlstate) => {
    rpcFails(message, sqlstate)

    const response = await patchSettings()

    expect(response.status).toBe(expected)
    expect(await response.text()).not.toContain('boom')
  })
})
