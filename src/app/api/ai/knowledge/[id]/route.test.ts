import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  /** The row the delete matched, or null when it matched none. */
  deleted: null as { id: string } | null,
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: vi.fn(),
  requireWritable: async () => {
    const query = {
      delete: () => query,
      eq: () => query,
      select: () => query,
      maybeSingle: async () => ({ data: h.deleted, error: null }),
    }
    return { accountId: 'acc-1', userId: 'user-1', supabase: { from: () => query } }
  },
  toErrorResponse: vi.fn(),
}))

import { DELETE } from './route'

const remove = () =>
  DELETE(new Request('http://t/api/ai/knowledge/doc-1', { method: 'DELETE' }), {
    params: Promise.resolve({ id: 'doc-1' }),
  })

describe('DELETE /api/ai/knowledge/[id]', () => {
  it('answers 404 when the account has no such document', async () => {
    h.deleted = null

    expect((await remove()).status).toBe(404)
  })

  it('answers success when the document was deleted', async () => {
    h.deleted = { id: 'doc-1' }

    const response = await remove()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
  })
})
