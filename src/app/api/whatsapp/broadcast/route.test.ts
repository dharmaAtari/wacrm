import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  send: vi.fn(),
  load: vi.fn(),
}))
vi.mock('@/lib/account-state/load', async (original) => ({
  ...(await original<typeof import('@/lib/account-state/load')>()),
  loadAccountState: state.load,
}))

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: {},
  }),
  toErrorResponse: vi.fn(),
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    const b = {
      from: () => b,
      select: () => b,
      eq: () => b,
      // The quota has its own tests (quota.test.ts).
      rpc: async () => ({ data: '2027-01-01', error: null }),
      single: async () => ({
        data: { phone_number_id: '1', access_token: 'x' },
        error: null,
      }),
    }
    return b
  },
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/template-body', () => ({
  resolveTemplateRow: async () => ({ row: null, language: 'en_US' }),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: state.send,
}))

import { POST } from './route'
import { UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'
import { MetaTimeoutError, MetaUnknownDeliveryError } from '@/lib/errors'

function send(phones: string[]) {
  return POST(
    new Request('http://t/api/whatsapp/broadcast', {
      method: 'POST',
      body: JSON.stringify({ template_name: 't', phone_numbers: phones }),
    })
  )
}

const phones = (count: number) =>
  Array.from({ length: count }, (_, i) => `+1555${String(i).padStart(7, '0')}`)

const writable = { status: 'active', writable: true, readable: true }
const suspended = { status: 'suspended', writable: false, readable: true }
const unknown = { status: null, writable: false, readable: false }

beforeEach(() => {
  state.send.mockReset()
  state.send.mockResolvedValue({ messageId: 'wamid.1' })
  state.load.mockReset()
  state.load.mockResolvedValue(writable)
})

describe('POST /api/whatsapp/broadcast limits', () => {
  it('refuses more than 1000 recipients and sends nothing', async () => {
    const res = await send(phones(1001))

    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('1000')
    expect(state.send).not.toHaveBeenCalled()
  })

  it('accepts 1000 recipients', async () => {
    const res = await send(phones(1000))

    expect(res.status).toBe(200)
    expect(state.send).toHaveBeenCalledTimes(1000)
  })

  it.each([
    ['suspended', suspended],
    ['of unknown status', unknown],
  ])('stops after 25 sends when the account is found %s', async (_, found) => {
    state.load.mockResolvedValue(found)

    const res = await send(phones(60))
    const body = await res.json()

    expect(state.load).toHaveBeenCalledWith(expect.anything(), 'acc-1')
    expect(state.send).toHaveBeenCalledTimes(25)
    expect(body).toMatchObject({ total: 60, sent: 25, failed: 35 })
    expect(body.results).toHaveLength(60)
    expect(body.results[25]).toMatchObject({ status: 'failed' })
    expect(body.results[25].error).toBeTruthy()
  })

  it('asks again every 25 recipients', async () => {
    state.load.mockResolvedValueOnce(writable).mockResolvedValue(suspended)

    await send(phones(80))

    expect(state.send).toHaveBeenCalledTimes(50)
  })
})

describe('POST /api/whatsapp/broadcast logs', () => {
  it('names the recipient by position, never by number', async () => {
    state.send.mockRejectedValue(new Error('no route to +15551234567'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await POST(
      new Request('http://t/api/whatsapp/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          template_name: 't',
          phone_numbers: ['+15551234567'],
        }),
      })
    )

    const logged = log.mock.calls.flat().join(' ')
    log.mockRestore()
    expect(logged).toContain('recipient 1 of 1')
    expect(logged).not.toContain('5551234567')
  })
})

describe('POST /api/whatsapp/broadcast timeouts', () => {
  it('reports unknown delivery, not a failure to retry', async () => {
    state.send.mockRejectedValue(new MetaTimeoutError('slow'))
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})

    const body = await (await send(['+4915112345678'])).json()

    expect(state.send).toHaveBeenCalledTimes(1)
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      error: UNKNOWN_DELIVERY_ERROR,
    })
  })
})

describe('POST /api/whatsapp/broadcast with no clear answer from Meta', () => {
  it('reports unknown delivery and tries no other variant', async () => {
    state.send.mockRejectedValue(new MetaUnknownDeliveryError('reset'))
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})

    const body = await (await send(['+4915112345678'])).json()

    expect(state.send).toHaveBeenCalledTimes(1)
    expect(body.results[0].error).toBe(UNKNOWN_DELIVERY_ERROR)
  })
})
