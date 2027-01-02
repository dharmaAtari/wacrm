import { beforeEach, describe, expect, it, vi } from 'vitest'

import { quotaFake, releasedArgs } from '@/lib/whatsapp/quota-fake.test-helper'

const h = vi.hoisted(() => ({
  db: null as unknown,
  send: vi.fn(),
  tasks: [] as (() => Promise<unknown>)[],
}))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => h.tasks.push(task),
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireWritable: async () => ({ accountId: 'acc-1', userId: 'user-1', supabase: h.db }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({ success: true }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: h.send,
}))

import { POST } from './route'

let fake: ReturnType<typeof quotaFake>

// Rows as the dashboard wizard inserts them from the browser: nothing was
// reserved for them when they were written.
const recipient = (id: string) => ({
  id,
  contact_id: `c-${id}`,
  template_params: [],
  contact: { phone: '+14155550123' },
})

const setUp = (recipients: unknown[]) => {
  fake = quotaFake({
    broadcasts: [{ id: 'b-1', template_name: 't', template_language: 'en_US' }],
    broadcast_recipients: recipients,
    whatsapp_config: { phone_number_id: '1', access_token: 'x' },
  })
  h.db = fake.db
}

const resume = (scope = 'pending') =>
  POST(
    new Request('http://t/api/whatsapp/broadcast/b-1/resume', {
      method: 'POST',
      body: JSON.stringify({ scope, account_id: 'acc-evil' }),
    }),
    { params: Promise.resolve({ id: 'b-1' }) },
  )

const lockReleased = () =>
  fake.state.updates.some((u) => u.row.delivery_locked_at === null)
const markedSending = () => fake.state.updates.some((u) => u.row.status === 'sending')

beforeEach(() => {
  setUp([recipient('r-1'), recipient('r-2')])
  h.tasks.length = 0
  h.send.mockReset().mockImplementation(async ({ onRequest }) => {
    onRequest()
    return { messageId: 'wamid.1' }
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /api/whatsapp/broadcast/[id]/resume quota', () => {
  it.each(['pending', 'failed', 'all'])(
    'charges recipients inserted by the browser (scope %s)',
    async (scope) => {
      expect((await resume(scope)).status).toBe(202)
      await h.tasks[0]()

      expect(fake.state.reserved).toEqual([{ p_account_id: 'acc-1', p_n: 2 }])
      expect(h.send).toHaveBeenCalledTimes(2)
      expect(fake.state.released).toEqual([])
    },
  )

  it('answers 402, sends nothing and frees the lock over the quota', async () => {
    fake.state.period = null

    const res = await resume()

    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ code: 'plan_limit_broadcast_recipients', limit: 100 })
    expect(h.tasks).toHaveLength(0)
    expect(h.send).not.toHaveBeenCalled()
    expect(markedSending()).toBe(false)
    expect(lockReleased()).toBe(true)
  })

  it('refuses and frees the lock when the reservation fails', async () => {
    fake.state.reserveError = { code: '57014', message: 'secret_table' }

    const res = await resume()

    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret_table')
    expect(h.tasks).toHaveLength(0)
    expect(lockReleased()).toBe(true)
  })

  it('gives the reservation back when the pass cannot be started', async () => {
    const from = fake.db.from
    fake.db.from = (table: string) => {
      const chain = from(table)
      const update = chain.update as (row: Record<string, unknown>) => unknown
      chain.update = (row: Record<string, unknown>) => {
        if (row.status === 'sending') throw new Error('boom')
        return update(row)
      }
      return chain
    }

    expect((await resume()).status).toBe(500)

    expect(h.tasks).toHaveLength(0)
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })
})
