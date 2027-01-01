import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/account', () => ({
  requireWritable: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: {},
  }),
  toErrorResponse: vi.fn(),
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    const b = {
      from: () => b,
      select: () => b,
      eq: () => b,
      single: async () => ({
        data: { phone_number_id: '1', access_token: 'x' },
        error: null,
      }),
    }
    return b
  },
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/template-body', () => ({
  resolveTemplateRow: async () => ({ row: null, language: 'en_US' }),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: async () => {
    throw new Error('no route to +15551234567')
  },
}))

import { POST } from './route'

describe('POST /api/whatsapp/broadcast logs', () => {
  it('names the recipient by position, never by number', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await POST(
      new Request('http://t/api/whatsapp/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          template_name: 't',
          phone_numbers: ['+15551234567'],
        }),
      })
    )

    const logged = log.mock.calls.flat().join(' ')
    log.mockRestore()
    expect(logged).toContain('recipient 1 of 1')
    expect(logged).not.toContain('5551234567')
  })
})
