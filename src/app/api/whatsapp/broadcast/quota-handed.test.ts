import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  failedRequests,
  oneVariableTemplate,
  quotaFake,
  releasedArgs,
} from '@/lib/whatsapp/quota-fake.test-helper'

// The real meta-api, so that "handed to Meta" is decided where it happens.
const h = vi.hoisted(() => ({ db: null as unknown }))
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

import { POST } from './route'

let fake: ReturnType<typeof quotaFake>
const fetchMock = vi.fn()

const send = (params: string[]) =>
  POST(
    new Request('http://t/api/whatsapp/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        template_name: 't',
        recipients: [
          { phone: '+15550000001', params },
          { phone: '+15550000002', params },
        ],
      }),
    }),
  )

beforeEach(() => {
  fake = quotaFake({
    whatsapp_config: { phone_number_id: '1', access_token: 'x' },
    message_templates: [oneVariableTemplate],
  })
  h.db = fake.db
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.unstubAllGlobals())

describe('POST /api/whatsapp/broadcast: what counts as handed to Meta', () => {
  it('gives back recipients whose message could not be built', async () => {
    const res = await send([])

    expect(await res.json()).toMatchObject({ failed: 2 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })

  it.each(failedRequests)('keeps the charge when %s', async (_, answer) => {
    fetchMock.mockImplementation(answer)

    await send(['Ann'])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fake.state.released).toEqual([])
  })
})
