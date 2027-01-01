import { describe, it, expect, vi, beforeEach } from 'vitest'

// ------------------------------------------------------------
// Regression coverage for GHSA-xvrq-88hg-44q6.
//
// The per-automation handlers mutate through the service-role client,
// so tenancy is theirs to enforce. They used to match the row on
// `automations.user_id` (the immutable author), which a user removed
// from the account still satisfies — `remove_account_member` reseats
// them as `owner` of a fresh personal account, so `requireWritable('agent')`
// passes and the account is never compared.
//
// The scenario below is exactly that: caller is an owner of `acc-new`,
// the automation lives in `acc-old`, and `user_id` still matches them.
// Every handler must answer 404 and touch nothing.
// ------------------------------------------------------------

const h = vi.hoisted(() => ({
  state: {
    /** The one automation row the fake DB holds. */
    row: {
      id: 'auto-1',
      account_id: 'acc-old',
      user_id: 'user-removed',
      name: 'Old account automation',
      description: null as string | null,
      is_active: false,
      trigger_type: 'keyword_match',
      trigger_config: { keywords: ['hi'] },
    } as Record<string, unknown>,
    /** Account the mocked `requireWritable` / `getCurrentAccount` resolve. */
    callerAccountId: 'acc-new',
    callerUserId: 'user-removed',
    /** Whether the request names another automation's step id. */
    foreignStepId: false,
    /** Writes the fake DB accepted, by table + operation. */
    writes: [] as { table: string; op: string; filters: [string, unknown][] }[],
    /** Error the next update resolves with, and the plan reads behind it. */
    updateError: null as unknown,
    limits: null as unknown,
  },
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

// The handlers no longer reach for the cookie-scoped SSR client, but
// keep it mocked: without this the pre-patch code under test would fail
// on `next/headers` instead of on the tenancy assertion, which would
// make this file useless as a regression test.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({
        data: { user: { id: h.state.callerUserId } },
        error: null,
      }),
    },
  }),
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({
    accountId: h.state.callerAccountId,
    userId: h.state.callerUserId,
    role: 'owner',
  }),
  requireWritable: async () => ({
    accountId: h.state.callerAccountId,
    userId: h.state.callerUserId,
    role: 'owner',
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

vi.mock('@/lib/automations/steps-tree', () => ({
  stepIdsTakenElsewhere: async () => h.state.foreignStepId,
  loadStepsTree: async () => [],
  replaceSteps: async () => null,
  insertSteps: async () => null,
  copySteps: async () => null,
}))

/**
 * Minimal PostgREST-shaped stub: `.eq()` accumulates filters, and a
 * terminal call only sees the row when every filter matches it. That
 * makes the fake enforce the same predicate the real database would,
 * so a handler that forgets `account_id` genuinely reads the foreign
 * row instead of the test having to assert on call shapes.
 */
function chain(table: string, op: string) {
  const filters: [string, unknown][] = []
  const matches = () =>
    filters.every(([col, val]) => h.state.row[col] === val)
  const api = {
    eq(col: string, val: unknown) {
      filters.push([col, val])
      return api
    },
    maybeSingle: async () => ({
      data: matches() ? h.state.row : null,
      error: null,
    }),
    single: async () => ({
      data: matches() ? h.state.row : null,
      error: matches() ? null : { message: 'no rows' },
    }),
    select: () => api,
    order: () => api,
    then(resolve: (v: { data: unknown; error: unknown }) => unknown) {
      if (op === 'update' && h.state.updateError) {
        return Promise.resolve({ data: null, error: h.state.updateError }).then(resolve)
      }
      // Terminal `await` on an update/delete with no .select().
      if (op !== 'select' && matches()) {
        h.state.writes.push({ table, op, filters: [...filters] })
      }
      const data = op === 'select' ? null : matches() ? [h.state.row] : []
      return Promise.resolve({ data, error: null }).then(resolve)
    },
  }
  return api
}

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: (h.state.limits as { rpc?: unknown } | null)?.rpc,
    from: (table: string) => ({
      // A count or a usage read belongs to the plan refusal.
      select: (columns?: string, options?: { head?: boolean }) =>
        options?.head
          ? (h.state.limits as ReturnType<typeof fakeLimitDb>).from(table)
          : chain(table, 'select'),
      update: () => chain(table, 'update'),
      delete: () => chain(table, 'delete'),
      insert: (row: Record<string, unknown>) => {
        h.state.writes.push({
          table,
          op: 'insert',
          filters: Object.entries(row),
        })
        return {
          select: () => ({
            single: async () => ({
              data: { ...row, id: 'auto-copy' },
              error: null,
            }),
          }),
        }
      },
    }),
  }),
}))

import {
  fakeLimitDb,
  limitError,
  otherCheckError,
} from '@/lib/account-state/limit-db.test-helper'
import { GET, PATCH, DELETE } from './route'
import { POST as DUPLICATE } from './duplicate/route'

const params = Promise.resolve({ id: 'auto-1' })

beforeEach(() => {
  h.state.writes = []
  h.state.callerAccountId = 'acc-new'
  h.state.foreignStepId = false
  h.state.updateError = null
})

describe('automations/[id] tenancy (GHSA-xvrq-88hg-44q6)', () => {
  it('refuses a removed member who still matches user_id', async () => {
    const get = (await GET(new Request('http://t/'), { params })) as unknown as {
      status: number
    }
    expect(get.status).toBe(404)

    const patch = (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'pwned' }),
      }),
      { params },
    )) as unknown as { status: number }
    expect(patch.status).toBe(404)

    const del = (await DELETE(new Request('http://t/'), {
      params,
    })) as unknown as { status: number }
    expect(del.status).toBe(404)

    const dup = (await DUPLICATE(new Request('http://t/', { method: 'POST' }), {
      params,
    })) as unknown as { status: number }
    expect(dup.status).toBe(404)

    // Nothing was written into the account the caller left.
    expect(h.state.writes).toEqual([])
  })

  it('still serves a member of the automation own account', async () => {
    h.state.callerAccountId = 'acc-old'

    const get = (await GET(new Request('http://t/'), { params })) as unknown as {
      status: number
      body: { automation: { id: string } }
    }
    expect(get.status).toBe(200)
    expect(get.body.automation.id).toBe('auto-1')

    const patch = (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed' }),
      }),
      { params },
    )) as unknown as { status: number }
    expect(patch.status).toBe(200)

    const dup = (await DUPLICATE(new Request('http://t/', { method: 'POST' }), {
      params,
    })) as unknown as { status: number }
    expect(dup.status).toBe(201)
  })

  it('deletes exactly the caller account row', async () => {
    h.state.callerAccountId = 'acc-old'

    const del = (await DELETE(new Request('http://t/'), {
      params,
    })) as unknown as { status: number; body: unknown }
    expect(del.status).toBe(200)
    expect(del.body).toEqual({ ok: true })
    expect(h.state.writes).toEqual([
      {
        table: 'automations',
        op: 'delete',
        filters: [
          ['id', 'auto-1'],
          ['account_id', 'acc-old'],
        ],
      },
    ])
  })

  it('clones into the caller account, never the row stored account', async () => {
    h.state.callerAccountId = 'acc-old'
    await DUPLICATE(new Request('http://t/', { method: 'POST' }), { params })
    const insert = h.state.writes.find(
      (w) => w.table === 'automations' && w.op === 'insert',
    )
    expect(insert).toBeDefined()
    expect(insert!.filters).toContainEqual(['account_id', 'acc-old'])
  })
})

describe('PATCH with another automation\u2019s step id', () => {
  it('answers 404 before writing anything', async () => {
    h.state.callerAccountId = 'acc-old'
    h.state.foreignStepId = true

    const patch = (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed', steps: [] }),
      }),
      { params },
    )) as unknown as { status: number }

    expect(patch.status).toBe(404)
    expect(h.state.writes).toEqual([])
  })
})

describe('PATCH at the plan limit', () => {
  const rename = async () => {
    h.state.callerAccountId = 'acc-old'
    return (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed' }),
      }),
      { params },
    )) as unknown as { status: number; body: Record<string, unknown> }
  }

  it('answers 402 plan_limit_automations', async () => {
    h.state.limits = fakeLimitDb({ limit: 1, automations: 1 })
    h.state.updateError = limitError('plan_limit_automations')
    const res = await rename()
    expect(res.status).toBe(402)
    expect(res.body).toMatchObject({ code: 'plan_limit_automations', limit: 1, used: 1 })
  })

  it('answers 500 for an unrelated check violation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.state.updateError = otherCheckError
    expect((await rename()).status).toBe(500)
  })
})
