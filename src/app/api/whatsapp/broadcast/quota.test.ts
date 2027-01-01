import { beforeEach, describe, expect, it, vi } from 'vitest'

import { quotaFake, releasedArgs } from '@/lib/whatsapp/quota-fake.test-helper'

const h = vi.hoisted(() => ({
  send: vi.fn(),
  load: vi.fn(),
  db: null as unknown,
}))
vi.mock('@/lib/account-state/load', async (original) => ({
  ...(await original<typeof import('@/lib/account-state/load')>()),
  loadAccountState: h.load,
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireWritable: async () => ({ accountId: 'acc-1', userId: 'user-1', supabase: h.db }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({ success: true }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTemplateMessage: h.send }))

import { POST } from './route'

let fake: ReturnType<typeof quotaFake>

const send = (recipients: unknown[]) =>
  POST(
    new Request('http://t/api/whatsapp/broadcast', {
      method: 'POST',
      body: JSON.stringify({ template_name: 't', recipients, account_id: 'acc-evil' }),
    }),
  )

const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ phone: `+1555${String(i).padStart(7, '0')}` }))

const writable = { status: 'active', writable: true, readable: true }
const suspended = { status: 'suspended', writable: false, readable: true }

beforeEach(() => {
  fake = quotaFake({ whatsapp_config: { phone_number_id: '1', access_token: 'x' } })
  h.db = fake.db
  h.send.mockReset().mockImplementation(async ({ onRequest }) => {
    onRequest()
    return { messageId: 'wamid.1' }
  })
  h.load.mockReset().mockResolvedValue(writable)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /api/whatsapp/broadcast quota', () => {
  it('reserves the recipients of the request for the session account', async () => {
    expect((await send(people(3))).status).toBe(200)

    expect(fake.state.reserved).toEqual([{ p_account_id: 'acc-1', p_n: 3 }])
    expect(fake.state.released).toEqual([])
  })

  it('answers 402 and sends nothing over the quota', async () => {
    fake.state.period = null

    const res = await send(people(3))

    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({
      code: 'plan_limit_broadcast_recipients',
      limit: 100,
      used: 90,
      error: expect.stringContaining('100'),
    })
    expect(h.send).not.toHaveBeenCalled()
    expect(fake.state.released).toEqual([])
  })

  it.each([
    ['answers an error', () => (fake.state.reserveError = { code: '57014', message: 'secret_table' })],
    ['throws', () => (fake.state.reserveThrows = true)],
  ])('refuses and sends nothing when the reservation %s', async (_, fail) => {
    fail()

    const res = await send(people(3))

    expect(res.status).toBe(500)
    expect(await res.text()).not.toMatch(/secret_table|ECONNREFUSED/)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('gives back invalid numbers but not those Meta rejected', async () => {
    h.send.mockImplementation(async ({ onRequest }) => {
      onRequest()
      throw new Error('rejected')
    })

    await send([{ phone: '12' }, ...people(2)])

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 1)])
  })

  it('gives back the recipients a suspension stopped', async () => {
    h.load.mockResolvedValue(suspended)

    await send(people(60))

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 35)])
  })

  it('gives back what was never handed to Meta when the pass throws', async () => {
    const res = await send([...people(2), null, ...people(2)])

    expect(res.status).toBe(500)
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 3)])
  })
})
