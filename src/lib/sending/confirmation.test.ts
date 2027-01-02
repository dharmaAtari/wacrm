import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SupabaseClient } from '@supabase/supabase-js'

import { sendStopConfirmation } from './confirmation'

const h = vi.hoisted(() => ({ rpc: vi.fn(), send: vi.fn(), persist: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => ({ rpc: h.rpc }) }))
// The gate takes every send function, used or not.
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: h.send,
  sendTemplateMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendReactionMessage: vi.fn(),
}))
vi.mock('@/lib/whatsapp/engine-send', () => ({ persistBotMessage: h.persist }))

const TEXT = 'You will get no more messages from us. Reply START to resume.'
const db = {} as SupabaseClient
const args = {
  accountId: 'acc-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  phoneNumberId: 'pn-1',
  accessToken: 'token',
  to: '15551230000',
}

beforeEach(() => {
  h.rpc.mockReset().mockResolvedValue({ data: { result: 'ok' }, error: null })
  h.send.mockReset().mockResolvedValue({ messageId: 'wamid.OUT' })
  h.persist.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('sendStopConfirmation', () => {
  it('sends one system session message and stores it as a bot message', async () => {
    await sendStopConfirmation(db, args)

    expect(h.rpc).toHaveBeenCalledWith('authorize_send', {
      p_account_id: 'acc-1',
      p_contact_id: 'contact-1',
      p_phone: '15551230000',
      p_kind: 'session',
      p_category: null,
      p_source: 'system',
      p_prepaid: false,
    })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.persist).toHaveBeenCalledWith(db, {
      accountId: 'acc-1',
      conversationId: 'conv-1',
      row: { content_type: 'text', content_text: TEXT, message_id: 'wamid.OUT', status: 'sent' },
      lastMessageText: TEXT,
    })
  })

  it('sends and stores nothing when the gate refuses', async () => {
    h.rpc.mockResolvedValue({
      data: { result: 'account_not_writable', status: 'suspended' },
      error: null,
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(sendStopConfirmation(db, args)).resolves.toBeUndefined()

    expect(h.send).not.toHaveBeenCalled()
    expect(h.persist).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('does not throw when the send fails, and logs no number or text', async () => {
    h.send.mockRejectedValue(new Error(`${args.to}: ${TEXT}`))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(sendStopConfirmation(db, args)).resolves.toBeUndefined()

    expect(h.persist).not.toHaveBeenCalled()
    expect(log.mock.calls).toEqual([['[opt-out] confirmation failed:', 'Error']])
  })
})
