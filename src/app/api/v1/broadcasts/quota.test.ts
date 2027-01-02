import { beforeEach, describe, expect, it, vi } from 'vitest'

import { quotaFake, releasedArgs } from '@/lib/whatsapp/quota-fake.test-helper'

const h = vi.hoisted(() => ({
  db: null as unknown,
  send: vi.fn(),
  claim: vi.fn(),
  tasks: [] as (() => Promise<unknown>)[],
}))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => h.tasks.push(task),
}))
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({ accountId: 'acc-1', supabase: h.db }),
}))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: async () => 'user-1',
  findOrCreateContact: async () => ({ id: 'c1' }),
}))
vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: h.claim,
  releaseBroadcastDelivery: vi.fn(),
  renewBroadcastDelivery: vi.fn(),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: h.send,
}))

import { POST } from './route'

let fake: ReturnType<typeof quotaFake>

const create = () =>
  POST(
    new Request('http://t/api/v1/broadcasts', {
      method: 'POST',
      body: JSON.stringify({
        template_name: 't',
        recipients: [{ to: '+15551234567' }],
        account_id: 'acc-evil',
      }),
    }),
  )

beforeEach(() => {
  fake = quotaFake({ whatsapp_config: { phone_number_id: '1', access_token: 'x' } })
  fake.state.rpcResult = {
    data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
    error: null,
  }
  h.db = fake.db
  h.tasks.length = 0
  h.send.mockReset()
  h.claim.mockReset().mockResolvedValue({ broadcastId: 'b-1' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /api/v1/broadcasts quota', () => {
  it('answers 402 in the API envelope and sends nothing', async () => {
    fake.state.period = null

    const res = await create()

    expect(res.status).toBe(402)
    expect(await res.json()).toEqual({
      error: {
        code: 'plan_limit_broadcast_recipients',
        message: expect.stringContaining('100'),
      },
    })
    expect(fake.state.reserved).toEqual([{ p_account_id: 'acc-1', p_n: 1 }])
    expect(h.tasks).toHaveLength(0)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('gives the reservation back when the delivery is not claimed', async () => {
    h.claim.mockResolvedValue(null)

    expect((await create()).status).toBe(202)

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 1)])
  })

  it('gives the reservation back when claiming throws', async () => {
    h.claim.mockRejectedValue(new Error('boom'))

    expect((await create()).status).toBe(500)

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 1)])
  })
})
