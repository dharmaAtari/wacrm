import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ForbiddenError } from '@/lib/auth/account'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  requireWritable: vi.fn(),
  /** The error the caller's update of the contact answers with. */
  saveError: null as { code: string } | null,
  /** The error every update of runs and waits answers with. */
  endError: null as { code: string } | null,
  endThrows: false,
}))

/** Updates and filters that really match rows. */
function client(errorFor: (table: string) => { code: string } | null) {
  return {
    from: (table: string) => {
      const filters: ((row: Row) => boolean)[] = []
      let patch: Row = {}
      const run = () => {
        const error = errorFor(table)
        if (error) return { data: null, error }
        const hit = (h.tables[table] ?? []).filter((row) => filters.every((f) => f(row)))
        for (const row of hit) Object.assign(row, patch)
        return { data: hit, error: null }
      }
      const query = {
        update: (next: Row) => ((patch = next), query),
        select: () => query,
        eq: (column: string, value: unknown) => (
          filters.push((row) => row[column] === value), query
        ),
        in: (column: string, values: unknown[]) => (
          filters.push((row) => values.includes(row[column])), query
        ),
        maybeSingle: async () => {
          const { data, error } = run()
          return { data: data?.[0] ?? null, error }
        },
        then: (resolve: (r: unknown) => unknown) => resolve(run()),
      }
      return query
    },
  }
}

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireWritable: h.requireWritable,
}))
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => {
    if (h.endThrows) throw new Error('internal detail')
    return client(() => h.endError)
  },
}))

import { POST } from './route'

const optOut = (id = 'c-1') =>
  POST(new Request(`http://localhost/api/contacts/${id}/opt-out`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  })

const statuses = (table: string) => Object.fromEntries(h.tables[table].map((r) => [r.id, r.status]))

beforeEach(() => {
  h.saveError = null
  h.endError = null
  h.endThrows = false
  h.tables = {
    contacts: [
      { id: 'c-1', account_id: 'acc-1' },
      { id: 'c-9', account_id: 'acc-2' },
    ],
    flow_runs: [
      { id: 'run', account_id: 'acc-1', contact_id: 'c-1', status: 'active' },
      { id: 'other-contact', account_id: 'acc-1', contact_id: 'c-2', status: 'active' },
      { id: 'other-account', account_id: 'acc-2', contact_id: 'c-1', status: 'active' },
    ],
    automation_pending_executions: [
      { id: 'timer', account_id: 'acc-1', contact_id: 'c-1', status: 'pending' },
      { id: 'reply', account_id: 'acc-1', contact_id: 'c-1', status: 'awaiting_reply' },
      { id: 'done', account_id: 'acc-1', contact_id: 'c-1', status: 'done' },
      { id: 'other-account', account_id: 'acc-2', contact_id: 'c-1', status: 'pending' },
    ],
  }
  h.requireWritable.mockReset().mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: client(() => h.saveError),
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /api/contacts/[id]/opt-out', () => {
  it('needs an agent of a writable account', async () => {
    h.requireWritable.mockRejectedValue(new ForbiddenError('no'))

    const res = await optOut()

    expect(h.requireWritable).toHaveBeenCalledWith('agent')
    expect(res.status).toBe(403)
    expect(h.tables.contacts[0].opted_out_at).toBeUndefined()
    expect(statuses('flow_runs').run).toBe('active')
  })

  it('opts the contact out and ends only its runs and waits', async () => {
    const res = await optOut()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ opted_out_at: h.tables.contacts[0].opted_out_at })
    expect(h.tables.contacts[0].opted_out_at).toEqual(expect.any(String))
    expect(statuses('flow_runs')).toEqual({
      run: 'cancelled',
      'other-contact': 'active',
      'other-account': 'active',
    })
    expect(statuses('automation_pending_executions')).toEqual({
      timer: 'expired',
      reply: 'expired',
      done: 'done',
      'other-account': 'pending',
    })
  })

  it("answers 404 for another account's contact and ends nothing", async () => {
    const res = await optOut('c-9')

    expect(res.status).toBe(404)
    expect(h.tables.contacts[1].opted_out_at).toBeUndefined()
    expect(statuses('flow_runs').run).toBe('active')
  })

  it.each([
    ['22P02', 404],
    ['XX000', 500],
  ])('answers a save that fails with %s as %i, and ends nothing', async (code, status) => {
    h.saveError = { code }

    const res = await optOut()

    expect(res.status).toBe(status)
    expect(statuses('flow_runs').run).toBe('active')
  })

  it.each(['answers an error', 'throws'])('still reports the opt-out when ending runs %s', async (how) => {
    if (how === 'throws') h.endThrows = true
    else h.endError = { code: 'XX000' }

    const res = await optOut()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ opted_out_at: expect.any(String) })
  })
})
