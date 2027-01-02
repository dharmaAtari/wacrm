import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  accountStatus: 'active' as string | null,
  inserts: 0,
  permit: 'ok',
  rpc: [] as { name: string; args: Record<string, unknown> }[],
}))

const meta = vi.hoisted(() => ({
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.flow' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.flow' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.flow' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.flow' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.flow' })),
  sendReactionMessage: vi.fn(async () => ({ messageId: 'wamid.flow' })),
}))

vi.mock('@/lib/whatsapp/meta-api', () => meta)
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpc.push({ name, args })
      return {
        data: { result: state.permit, status: 'suspended' },
        error: null,
      }
    },
    from(table: string) {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        update: () => b,
        insert: () => {
          state.inserts++
          return b
        },
        maybeSingle: async () => {
          if (table === 'accounts') {
            return {
              data: state.accountStatus ? { status: state.accountStatus } : null,
              error: null,
            }
          }
          if (table === 'contacts') {
            return { data: { id: 'ct-1', phone: '15551234567', wa_user_id: null }, error: null }
          }
          return { data: { id: 'cv-1' }, error: null }
        },
        single: async () => ({
          data: { phone_number_id: 'pn-1', access_token: 'token' },
          error: null,
        }),
        then: (resolve: (r: { data: null; error: null }) => unknown) =>
          resolve({ data: null, error: null }),
      }
      return b
    },
  }),
}))

import { UserFacingError } from '@/lib/errors'
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendMedia,
  engineSendText,
} from './meta-send'

const TARGET = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
  source: 'flow' as const,
}

const SENDERS = {
  text: () => engineSendText({ ...TARGET, text: 'hello' }),
  media: () =>
    engineSendMedia({ ...TARGET, kind: 'image', link: 'https://cdn.example.com/a.png' }),
  buttons: () =>
    engineSendInteractiveButtons({
      ...TARGET,
      bodyText: 'pick',
      buttons: [{ id: 'a', title: 'A' }],
    }),
  list: () =>
    engineSendInteractiveList({
      ...TARGET,
      bodyText: 'pick',
      buttonLabel: 'open',
      sections: [{ rows: [{ id: 'a', title: 'A' }] }],
    }),
}

const metaCalls = () =>
  Object.values(meta).reduce((total, fn) => total + fn.mock.calls.length, 0)

beforeEach(() => {
  state.accountStatus = 'active'
  state.inserts = 0
  state.permit = 'ok'
  state.rpc = []
  for (const fn of Object.values(meta)) fn.mockClear()
})

describe.each(Object.entries(SENDERS))('flow %s send — account status', (_, send) => {
  it('sends for an active account', async () => {
    await send()

    expect(metaCalls()).toBe(1)
    expect(state.rpc.map((c) => [c.name, c.args.p_source])).toEqual([
      ['authorize_send', 'flow'],
    ])
  })

  it('calls nothing when the gate refuses', async () => {
    state.permit = 'account_not_writable'

    await expect(send()).rejects.toMatchObject({
      name: 'SendRefusedError',
      message: 'Your organization is suspended.',
    })

    expect(metaCalls()).toBe(0)
    expect(state.inserts).toBe(0)
  })

  it.each(['suspended', 'cancelled', null])(
    'refuses and calls nothing when the status reads %s',
    async (status) => {
      state.accountStatus = status

      await expect(send()).rejects.toThrow(/cannot send/)

      expect(metaCalls()).toBe(0)
      expect(state.inserts).toBe(0)
    },
  )
})

describe('flow send — phone variants', () => {
  it('asks the gate once however many forms of the number are tried', async () => {
    meta.sendTextMessage.mockRejectedValueOnce(
      new UserFacingError('(#131030) Recipient phone number not in allowed list'),
    )

    await engineSendText({ ...TARGET, text: 'hello' })

    expect(meta.sendTextMessage).toHaveBeenCalledTimes(2)
    expect(state.rpc).toHaveLength(1)
  })
})
