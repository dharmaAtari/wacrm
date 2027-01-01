import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  steps: [] as string[],
  tasks: [] as (() => Promise<unknown>)[],
  claim: vi.fn(),
  release: vi.fn(),
  deliver: vi.fn(),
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
vi.mock('@/lib/api/v1/contacts', () => ({
  resolveAuditUserId: async () => 'user-1',
  ContactError: class extends Error {},
}))
vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  createBroadcast: async () => ({
    broadcastId: 'b-1',
    accountId: 'acc-1',
    planned: [{}],
    rejected: 0,
    duplicates: 0,
  }),
  deliverBroadcast: state.deliver,
  BroadcastError: class extends Error {},
}))
vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: state.claim,
  releaseBroadcastDelivery: state.release,
}))

import { POST } from './route'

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
  state.claim.mockReset().mockImplementation(async () => {
    state.steps.push('claim')
    return true
  })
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
    expect(state.release).toHaveBeenCalledWith({ db: true }, 'b-1')
  })

  it('releases when the delivery throws', async () => {
    state.deliver.mockRejectedValue(new Error('boom'))

    await create()
    await expect(state.tasks[0]()).rejects.toThrow('boom')

    expect(state.release).toHaveBeenCalledWith({ db: true }, 'b-1')
  })

  it('does not deliver when another pass holds the broadcast', async () => {
    state.claim.mockResolvedValue(false)

    const res = await create()

    expect(res.status).toBe(202)
    expect(state.tasks).toHaveLength(0)
    expect(state.deliver).not.toHaveBeenCalled()
    expect(state.release).not.toHaveBeenCalled()
  })
})
