import { describe, expect, it, vi } from 'vitest'
import { providerHttpError } from '@/lib/ai/providers/shared'

const h = vi.hoisted(() => ({ fail: null as Error | null }))

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: () => {},
}))

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: {
      from: () => {
        const b = {
          select: () => b,
          eq: () => b,
          maybeSingle: async () => ({ data: { id: 'conv-1' }, error: null }),
        }
        return b
      },
    },
  }),
  toErrorResponse: vi.fn(),
}))
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', model: 'm' }),
}))
vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: async () => [{ role: 'user', content: 'hi' }],
}))
vi.mock('@/lib/ai/knowledge', () => ({
  retrieveKnowledge: async () => [],
  latestUserMessage: () => 'hi',
}))
vi.mock('@/lib/ai/generate', () => ({
  generateReply: async () => {
    throw h.fail
  },
}))

import { POST } from './route'

describe('POST /api/ai/draft', () => {
  it("does not hand the provider's words to the agent", async () => {
    h.fail = await providerHttpError(
      'OpenAI',
      Response.json(
        { error: { message: 'Incorrect key custom-secret-value, org acme' } },
        { status: 401 }
      ),
      'custom-secret-value'
    )
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await POST(
      new Request('http://t/api/ai/draft', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: '11111111-1111-4111-8111-111111111111',
        }),
      })
    )
    const answer = await res.text()

    const logged = JSON.stringify(log.mock.calls)
    log.mockRestore()
    expect(res.status).toBe(401)
    expect(answer).not.toContain('custom-secret-value')
    expect(answer).not.toContain('org acme')
    expect(logged).not.toContain('custom-secret-value')
  })
})
