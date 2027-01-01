import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  /** The broadcast row the account can see, or null. */
  row: null as { id: string } | null,
  /** What the lookup fails with, if anything. */
  error: null as { code: string; message: string } | null,
  filters: [] as [string, unknown][],
  /** What claiming the broadcast returns. */
  lock: null as object | null,
  tasks: [] as (() => Promise<unknown>)[],
  deliver: vi.fn(),
  renew: vi.fn(),
  release: vi.fn(),
}))

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => h.tasks.push(task),
}))

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => {
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => (h.filters.push([column, value]), query),
      maybeSingle: async () => ({ data: h.row, error: h.error }),
    }
    return { accountId: 'acc-1', userId: 'user-1', supabase: { from: () => query } }
  },
  toErrorResponse: vi.fn(),
}))

vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  RESUME_SCOPES: ['pending', 'failed', 'all'],
  claimBroadcastDelivery: async () => h.lock,
  markBroadcastSending: vi.fn(),
  planBroadcastResume: async () => ({ plan: { planned: [{}] }, remaining: 0, unsendable: 0 }),
  releaseBroadcastDelivery: h.release,
  renewBroadcastDelivery: h.renew,
}))

vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  BroadcastError: class extends Error {},
  deliverBroadcast: h.deliver,
  finalizeBroadcastStatus: vi.fn(),
}))

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: vi.fn() }))
// The quota has its own tests (quota.test.ts).
vi.mock('@/lib/whatsapp/broadcast-quota', () => ({
  reserveBroadcastQuota: async () => '2027-01-01',
  releaseBroadcastQuota: vi.fn(),
}))

import { POST } from './route'

const resume = () =>
  POST(
    new Request('http://t/api/whatsapp/broadcast/b-1/resume', {
      method: 'POST',
      body: '{}',
    }),
    { params: Promise.resolve({ id: 'b-1' }) }
  )

beforeEach(() => {
  h.row = null
  h.error = null
  h.filters = []
  h.lock = null
  h.tasks = []
})

describe('POST /api/whatsapp/broadcast/[id]/resume when the claim fails', () => {
  it('answers 404 for a broadcast the account does not have', async () => {
    expect((await resume()).status).toBe(404)
    expect(h.filters).toEqual([
      ['id', 'b-1'],
      ['account_id', 'acc-1'],
    ])
  })

  it('answers 409 for its own broadcast that is already being sent', async () => {
    h.row = { id: 'b-1' }

    expect((await resume()).status).toBe(409)
  })

  it('answers 500 when the broadcast cannot be read', async () => {
    h.error = { code: '57014', message: 'canceling statement: secret_table' }

    const response = await resume()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('secret_table')
  })

  it('answers 404 for an id that is not a uuid', async () => {
    h.error = { code: '22P02', message: 'invalid input syntax for type uuid' }

    expect((await resume()).status).toBe(404)
  })
})

describe('POST /api/whatsapp/broadcast/[id]/resume delivery lock', () => {
  it('renews and releases the lock it claimed', async () => {
    h.lock = { broadcastId: 'b-1' }

    expect((await resume()).status).toBe(202)
    await h.tasks[0]()
    await h.deliver.mock.calls[0][2]()

    expect(h.renew.mock.calls[0][1]).toBe(h.lock)
    expect(h.release.mock.calls[0][1]).toBe(h.lock)
  })
})
