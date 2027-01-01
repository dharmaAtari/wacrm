import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  updateError: null as unknown,
  limits: null as unknown,
}))

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => ({ accountId: 'acc-1' }),
  toErrorResponse: vi.fn(),
}))

vi.mock('@/lib/flows/validate', () => ({ validateFlowForActivation: () => [] }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { id: 'flow-1' } }) }),
      }),
    }),
  }),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    const limits = h.limits as ReturnType<
      typeof import('@/lib/account-state/limit-db.test-helper').fakeLimitDb
    >
    const read = {
      eq: () => read,
      maybeSingle: async () => ({ data: { name: 'f' } }),
      then: (resolve: (r: unknown) => unknown) => resolve({ data: [], error: null }),
    }
    const write = {
      eq: () => write,
      select: () => write,
      maybeSingle: async () => ({ data: null, error: h.updateError }),
    }
    return {
      rpc: limits.rpc,
      from: (table: string) => ({
        select: (_columns: string, options?: { head?: boolean }) =>
          options?.head ? limits.from(table) : read,
        update: () => write,
      }),
    }
  },
}))

import {
  fakeLimitDb,
  limitError,
  otherCheckError,
} from '@/lib/account-state/limit-db.test-helper'
import { POST } from './route'

const activate = () =>
  POST(
    new Request('http://localhost/api/flows/flow-1/activate', {
      method: 'POST',
      body: JSON.stringify({ status: 'active' }),
    }),
    { params: Promise.resolve({ id: 'flow-1' }) },
  )

describe('POST /api/flows/[id]/activate at the plan limit', () => {
  it('answers 402 plan_limit_automations', async () => {
    h.limits = fakeLimitDb({ limit: 3, automations: 2, flows: 1 })
    h.updateError = limitError('plan_limit_automations')
    const res = await activate()
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({
      code: 'plan_limit_automations',
      limit: 3,
      used: 3,
    })
  })

  it('answers 500 for an unrelated check violation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.limits = fakeLimitDb({ limit: 3 })
    h.updateError = otherCheckError
    expect((await activate()).status).toBe(500)
  })
})
