import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  sendReactionMessage: vi.fn(),
  setBusinessReaction: vi.fn(),
}))

const rows: Record<string, Record<string, unknown>> = {
  messages: { id: 'msg-1', message_id: 'wamid.in', conversation_id: 'cv-1' },
  conversations: {
    id: 'cv-1',
    account_id: 'acct-1',
    contact: { id: 'contact-1', phone: '+15551234567' },
  },
  whatsapp_config: { phone_number_id: 'pn-1', access_token: 'enc' },
}

const db = {
  from: (table: string) => {
    const b: Record<string, unknown> = {}
    b.select = () => b
    b.eq = () => b
    b.single = b.maybeSingle = async () => ({ data: rows[table], error: null })
    return b
  },
}

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWritable: vi.fn(async () => ({
    supabase: db,
    accountId: 'acct-1',
    userId: 'user-1',
  })),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => db }))
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({ ...db, rpc: h.rpc }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: vi.fn(),
  sendTemplateMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendReactionMessage: h.sendReactionMessage,
}))
vi.mock('@/lib/inbox/business-reaction', () => ({
  setBusinessReaction: h.setBusinessReaction,
  removeBusinessReaction: vi.fn(),
}))

import { POST } from './route'

const react = () =>
  POST(
    new Request('http://localhost/api/whatsapp/react', {
      method: 'POST',
      body: JSON.stringify({ message_id: 'msg-1', emoji: '\u{1F44D}' }),
    }),
  )

const permit = (result: string, status = 'active') =>
  h.rpc.mockResolvedValue({ data: { result, status, period: null }, error: null })

beforeEach(() => {
  h.rpc.mockReset()
  permit('ok')
  h.sendReactionMessage.mockReset().mockResolvedValue({ messageId: 'wamid.r' })
  h.setBusinessReaction.mockReset().mockResolvedValue(null)
})

describe('POST /api/whatsapp/react — the send gate', () => {
  it('authorises a reaction from the inbox, then sends it', async () => {
    const res = await react()

    expect(res.status).toBe(200)
    expect(h.rpc.mock.calls).toEqual([
      [
        'authorize_send',
        {
          p_account_id: 'acct-1',
          p_contact_id: 'contact-1',
          p_phone: '15551234567',
          p_kind: 'reaction',
          p_category: null,
          p_source: 'inbox',
          p_prepaid: false,
        },
      ],
    ])
    expect(h.sendReactionMessage).toHaveBeenCalledTimes(1)
  })

  it('refuses a suspended account with its status and code', async () => {
    permit('account_not_writable', 'suspended')

    const res = await react()
    const json = await res.json()

    expect(res.status).toBe(403)
    expect(json.code).toBe('account_suspended')
    expect(json.error).toBeTruthy()
    expect(json.error).not.toContain('Meta')
    expect(h.sendReactionMessage).not.toHaveBeenCalled()
    expect(h.setBusinessReaction).not.toHaveBeenCalled()
  })

  it('answers 500, not a Meta error, when the gate cannot answer', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '57014' } })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await react()

    log.mockRestore()
    expect(res.status).toBe(500)
    expect((await res.json()).error).not.toContain('Meta')
    expect(h.sendReactionMessage).not.toHaveBeenCalled()
  })

  it('still reports a Meta failure as one', async () => {
    h.sendReactionMessage.mockRejectedValue(new Error('boom'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await react()

    log.mockRestore()
    expect(res.status).toBe(502)
    expect(h.setBusinessReaction).not.toHaveBeenCalled()
  })
})
