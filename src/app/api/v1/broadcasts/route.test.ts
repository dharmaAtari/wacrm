import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  steps: [] as string[],
  tasks: [] as (() => Promise<unknown>)[],
  claim: vi.fn(),
  release: vi.fn(),
  renew: vi.fn(),
  deliver: vi.fn(),
  createError: null as Error | null,
}))

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => {
    state.steps.push('after')
    state.tasks.push(task)
  },
}))
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({ accountId: 'acc-1', supabase: { db: true } }),
}))
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: async () => 'user-1',
}))
vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  createBroadcast: async () => {
    if (state.createError) throw state.createError
    return {
      broadcastId: 'b-1',
      accountId: 'acc-1',
      planned: [{}],
      rejected: 0,
      duplicates: 0,
      optedOut: 2,
    }
  },
  deliverBroadcast: state.deliver,
  BroadcastError: class extends Error {},
}))
vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: state.claim,
  releaseBroadcastDelivery: state.release,
  renewBroadcastDelivery: state.renew,
}))

import { ContactError } from '@/lib/api/v1/contacts'
import { POST } from './route'

const lock = { accountId: 'acc-1', broadcastId: 'b-1', heldAt: 'then' }

const create = () =>
  POST(
    new Request('http://t/api/v1/broadcasts', {
      method: 'POST',
      body: JSON.stringify({ template_name: 't', recipients: [{ to: '+15551234567' }] }),
    }),
  )

beforeEach(() => {
  state.steps.length = 0
  state.tasks.length = 0
  state.createError = null
  state.claim.mockReset().mockImplementation(async () => {
    state.steps.push('claim')
    return lock
  })
  state.renew.mockReset().mockResolvedValue(true)
  state.release.mockReset().mockImplementation(async () => {
    state.steps.push('release')
  })
  state.deliver.mockReset().mockImplementation(async () => {
    state.steps.push('deliver')
  })
})

describe('POST /api/v1/broadcasts delivery lock', () => {
  it('claims before the response and releases after delivering', async () => {
    const res = await create()

    expect(res.status).toBe(202)
    expect(state.claim).toHaveBeenCalledWith({ db: true }, 'acc-1', 'b-1')
    expect(state.steps).toEqual(['claim', 'after'])

    await state.tasks[0]()

    expect(state.steps).toEqual(['claim', 'after', 'deliver', 'release'])
    expect(state.release).toHaveBeenCalledWith({ db: true }, lock)
  })

  it('hands the delivery the renewal of the lock it claimed', async () => {
    await create()
    await state.tasks[0]()
    await state.deliver.mock.calls[0][2]()

    expect(state.renew).toHaveBeenCalledWith({ db: true }, lock)
  })

  it('releases when the delivery throws', async () => {
    state.deliver.mockRejectedValue(new Error('boom'))

    await create()
    await expect(state.tasks[0]()).rejects.toThrow('boom')

    expect(state.release).toHaveBeenCalledWith({ db: true }, lock)
  })

  it('API says when not claimed', async () => {
    state.claim.mockResolvedValue(null)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await create()

    expect(res.status).toBe(202)
    expect((await res.json()).data.status).toBe('pending')
    // The id only: no template, recipient or message text.
    expect(logged.mock.calls).toEqual([
      ['[api/v1/broadcasts] delivery not claimed, nothing sent:', 'b-1'],
    ])
    logged.mockRestore()
    expect(state.tasks).toHaveLength(0)
    expect(state.deliver).not.toHaveBeenCalled()
    expect(state.release).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/broadcasts and opted-out contacts', () => {
  it('counts them in the response', async () => {
    const res = await create()

    expect((await res.json()).data).toMatchObject({ opted_out: 2, accepted: 1 })
  })
})

describe('POST /api/v1/broadcasts at the contact limit', () => {
  it('answers 402 with the plan code and sends nothing', async () => {
    state.createError = new ContactError('Limit reached', 402, 'plan_limit_contacts')

    const res = await create()

    expect(res.status).toBe(402)
    expect(await res.json()).toEqual({
      error: { code: 'plan_limit_contacts', message: 'Limit reached' },
    })
    expect(state.claim).not.toHaveBeenCalled()
    expect(state.tasks).toHaveLength(0)
  })
})
