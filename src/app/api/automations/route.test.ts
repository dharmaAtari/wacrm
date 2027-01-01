import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  inserts: 0,
  insertError: null as unknown,
  limits: null as unknown,
}))

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => ({ accountId: 'acc-1', userId: 'user-1' }),
  toErrorResponse: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { account_id: 'acc-1' } }) }),
      }),
    }),
  }),
}))

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => {
    const limits = h.limits as ReturnType<
      typeof import('@/lib/account-state/limit-db.test-helper').fakeLimitDb
    > | null
    return {
      rpc: limits?.rpc,
      from: (table: string) => ({
        ...limits?.from(table),
        insert: () => {
          h.inserts += 1
          return {
            select: () => ({
              single: async () =>
                h.insertError
                  ? { data: null, error: h.insertError }
                  : { data: { id: 'auto-1' }, error: null },
            }),
          }
        },
      }),
    }
  },
}))

vi.mock('@/lib/automations/steps-tree', () => ({
  insertSteps: vi.fn(),
  stepIdsTakenElsewhere: async () => true,
}))

import {
  fakeLimitDb,
  limitError,
  otherCheckError,
} from '@/lib/account-state/limit-db.test-helper'
import { POST } from './route'

describe('POST /api/automations', () => {
  it.each([false, true])(
    'refuses more than 200 steps (active: %s) and creates nothing',
    async (active) => {
      const step = { step_type: 'send_message', step_config: { text: 'hi' } }
      const response = await POST(
        new Request('http://t/api/automations', {
          method: 'POST',
          body: JSON.stringify({
            name: 'n',
            trigger_type: 'new_message_received',
            is_active: active,
            steps: [
              {
                step_type: 'condition',
                step_config: { subject: 'message_content', value: 'x' },
                branches: { yes: Array(200).fill(step) },
              },
            ],
          }),
        })
      )

      expect(response.status).toBe(400)
      expect(JSON.stringify(await response.json())).toContain('200')
      expect(h.inserts).toBe(0)
    }
  )

  it('answers 404 for a step id that another automation has, and creates nothing', async () => {
    const response = await POST(
      new Request('http://t/api/automations', {
        method: 'POST',
        body: JSON.stringify({
          name: 'n',
          trigger_type: 'keyword_match',
          steps: [{ id: 'taken', step_type: 'send_message', step_config: {} }],
        }),
      })
    )

    expect(response.status).toBe(404)
    expect(h.inserts).toBe(0)
  })
})

describe('POST /api/automations at the plan limit', () => {
  const create = () =>
    POST(
      new Request('http://t/api/automations', {
        method: 'POST',
        body: JSON.stringify({ name: 'n', trigger_type: 'keyword_match' }),
      })
    )

  it('answers 402 plan_limit_automations with the limit and what is used', async () => {
    h.limits = fakeLimitDb({ limit: 2, automations: 1, flows: 1 })
    h.insertError = limitError('plan_limit_automations')
    const response = await create()
    expect(response.status).toBe(402)
    expect(await response.json()).toMatchObject({
      code: 'plan_limit_automations',
      limit: 2,
      used: 2,
    })
  })

  it('answers 500 for an unrelated check violation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.insertError = otherCheckError
    expect((await create()).status).toBe(500)
  })
})
