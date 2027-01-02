import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { createBroadcast, deliverBroadcast, type BroadcastPlan } from './broadcast-core'
import { PERIOD, quotaFake, releasedArgs } from './quota-fake.test-helper'

const h = vi.hoisted(() => ({ send: vi.fn(), db: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: h.send,
}))
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: async (_db: unknown, _a: string, _u: string, c: { phone: string }) => ({
    id: c.phone,
  }),
}))

let fake: ReturnType<typeof quotaFake>
const db = () => fake.db as unknown as SupabaseClient

beforeEach(() => {
  fake = quotaFake({ whatsapp_config: { phone_number_id: '1', access_token: 'x' } })
  h.db = fake.db
  h.send.mockReset().mockImplementation(async ({ onRequest }) => {
    onRequest()
    return { messageId: 'wamid.1' }
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('createBroadcast quota', () => {
  const create = () =>
    createBroadcast(db(), 'acc-1', 'user-1', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550101' },
        { to: '+14155550102' },
        { to: '+14155550101' },
        { to: 'invalid' },
      ],
    })

  const created = {
    data: [
      { broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: '+14155550101' },
      { broadcast_id: 'b-1', recipient_id: 'r-2', contact_id: '+14155550102' },
    ],
    error: null,
  }

  it('reserves the deduplicated count and keeps the period on the plan', async () => {
    fake.state.rpcResult = created

    const plan = await create()

    expect(fake.state.reserved).toEqual([{ p_account_id: 'acc-1', p_n: 2 }])
    expect(plan.quotaPeriod).toBe(PERIOD)
    expect(fake.state.released).toEqual([])
  })

  it('refuses over the quota and stores nothing', async () => {
    fake.state.period = null

    await expect(create()).rejects.toMatchObject({
      code: 'plan_limit_broadcast_recipients',
      status: 402,
      message: expect.stringContaining('100'),
    })
    expect(fake.state.rpcs).toEqual([])
  })

  it('refuses when the reservation fails', async () => {
    fake.state.reserveError = { code: '57014', message: 'timeout' }

    await expect(create()).rejects.toThrow()
    expect(fake.state.rpcs).toEqual([])
  })

  it('gives the reservation back when the insert fails', async () => {
    fake.state.rpcResult = { data: null, error: { code: '23505' } }

    await expect(create()).rejects.toMatchObject({ status: 500 })
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })
})

describe('deliverBroadcast quota', () => {
  const plan = (count: number): BroadcastPlan => ({
    broadcastId: 'b-1',
    accountId: 'acc-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: 'pn-1',
    accessToken: 'token',
    templateRow: null,
    planned: Array.from({ length: count }, (_, i) => ({
      recipientRowId: `r-${i}`,
      contactId: `c-${i}`,
      phone: '14155550123',
      params: [],
    })),
    rejected: 0,
    quotaPeriod: PERIOD,
  })
  const kept = async () => true

  it('gives nothing back when every recipient was handed to Meta', async () => {
    h.send.mockImplementation(async ({ onRequest }) => {
      onRequest()
      throw new Error('rejected')
    })

    await deliverBroadcast(db(), plan(3), kept)

    expect(fake.state.released).toEqual([])
  })

  it('gives everything back when suspended before the first send', async () => {
    fake.state.permit = () => ({ result: 'account_not_writable', status: 'suspended' })

    await deliverBroadcast(db(), plan(3), kept)

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 3)])
  })

  it('gives back the rest when suspended during the pass', async () => {
    fake.state.permit = () =>
      fake.state.asked.length > 25
        ? { result: 'account_not_writable', status: 'suspended' }
        : { result: 'ok' }

    await deliverBroadcast(db(), plan(60), kept)

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 35)])
  })

  it('gives back the rest when the lock is lost', async () => {
    await deliverBroadcast(db(), plan(60), async () => false)

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 35)])
  })

  it('gives back the rest when the pass throws', async () => {
    const keepLock = async () => {
      throw new Error('boom')
    }

    await expect(deliverBroadcast(db(), plan(60), keepLock)).rejects.toThrow('boom')

    expect(fake.state.released).toEqual([releasedArgs('acc-1', 35)])
  })
})
