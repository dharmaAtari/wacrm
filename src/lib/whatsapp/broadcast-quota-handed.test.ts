import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import type { MessageTemplate } from '@/types'
import { deliverBroadcast } from './broadcast-core'
import {
  failedRequests,
  oneVariableTemplate,
  PERIOD,
  quotaFake,
  releasedArgs,
} from './quota-fake.test-helper'

// The real meta-api, so that "handed to Meta" is decided where it happens.
vi.mock('@/lib/account-state/load', async (original) => ({
  ...(await original<typeof import('@/lib/account-state/load')>()),
  loadAccountState: async () => ({ writable: true }),
}))

let fake: ReturnType<typeof quotaFake>
const fetchMock = vi.fn()

const deliver = (params: string[]) =>
  deliverBroadcast(
    fake.db as unknown as SupabaseClient,
    {
      broadcastId: 'b-1',
      accountId: 'acc-1',
      templateName: 't',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'token',
      templateRow: oneVariableTemplate as MessageTemplate,
      planned: [
        { recipientRowId: 'r-1', phone: '15550000001', params },
        { recipientRowId: 'r-2', phone: '15550000002', params },
      ],
      rejected: 0,
      quotaPeriod: PERIOD,
    },
    async () => true,
  )

beforeEach(() => {
  fake = quotaFake()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('deliverBroadcast: what counts as handed to Meta', () => {
  it('gives back recipients whose message could not be built', async () => {
    await deliver([])

    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })

  it.each(failedRequests)('keeps the charge when %s', async (_, answer) => {
    fetchMock.mockImplementation(answer)

    await deliver(['Ann'])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fake.state.released).toEqual([])
  })
})
