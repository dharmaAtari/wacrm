import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ inserts: 0 }))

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
  supabaseAdmin: () => ({
    from: () => ({
      insert: () => {
        h.inserts += 1
        return {
          select: () => ({ single: async () => ({ data: { id: 'auto-1' } }) }),
        }
      },
    }),
  }),
}))

vi.mock('@/lib/automations/steps-tree', () => ({
  insertSteps: vi.fn(),
  stepIdsTakenElsewhere: async () => true,
}))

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
