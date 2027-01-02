import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  templateRows: [] as unknown[],
  insertedMessage: null as Record<string, unknown> | null,
  accountStatus: 'active' as string | null,
  permit: 'ok',
  rpc: [] as { name: string; args: Record<string, unknown> }[],
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
}))

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpc.push({ name, args })
      return { data: { result: state.permit, status: 'active' }, error: null }
    },
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') state.insertedMessage = row
          return builder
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
          if (table === 'conversations') return { data: { id: 'cv-1' }, error: null }
          return { data: null, error: null }
        },
        single: async () => {
          if (table === 'whatsapp_config') {
            return { data: { phone_number_id: 'pn-1', waba_id: 'waba-1', access_token: 'token' }, error: null }
          }
          return { data: null, error: null }
        },
        then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? state.templateRows : null,
            error: null,
          }),
      }
      return builder
    },
  }),
}))

import { engineSendInteractive, engineSendTemplate, engineSendText } from './meta-send'

type FetchResult = { ok: boolean; json: () => Promise<unknown> }

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<FetchResult>>(
  async () => ({
    ok: true,
    json: async () => ({ messages: [{ id: 'wamid.auto' }] }),
  }),
)

function sentTemplate(): Record<string, unknown> {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const init = fetchMock.mock.calls[0][1]
  return JSON.parse(String(init?.body)).template
}

const BASE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  waba_id: 'waba-1',
  language: 'en_US',
  meta_template_id: 'meta-1',
  body_text: 'Your order {{1}} ships on {{2}}',
  created_at: '2026-01-01T00:00:00Z',
}

const SEND_ARGS = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
  templateName: 'order_update',
  language: 'en_US',
  params: ['A123', 'Friday'],
  source: 'automation' as const,
}

const BODY_COMPONENT = {
  type: 'body',
  parameters: [
    { type: 'text', text: 'A123' },
    { type: 'text', text: 'Friday' },
  ],
}

beforeEach(() => {
  state.templateRows = []
  state.insertedMessage = null
  state.accountStatus = 'active'
  state.permit = 'ok'
  state.rpc = []
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('engineSendTemplate — header component', () => {
  it.each(['image', 'video', 'document'] as const)(
    'sends the stored %s header as a header parameter',
    async (headerType) => {
      state.templateRows = [
        {
          ...BASE_ROW,
          header_type: headerType,
          header_media_url: `https://cdn.example.com/header.${headerType}`,
        },
      ]

      await engineSendTemplate(SEND_ARGS)

      expect(sentTemplate()).toEqual({
        name: 'order_update',
        language: { code: 'en_US' },
        components: [
          {
            type: 'header',
            parameters: [
              {
                type: headerType,
                [headerType]: { link: `https://cdn.example.com/header.${headerType}` },
              },
            ],
          },
          BODY_COMPONENT,
        ],
      })
      expect(state.insertedMessage?.media_url).toBe(
        `https://cdn.example.com/header.${headerType}`,
      )
    },
  )

  it('fails before calling Meta when a text header variable has no value', async () => {
    state.templateRows = [
      { ...BASE_ROW, header_type: 'text', header_content: 'Hi {{1}}' },
    ]

    await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(
      /Header text variable \{\{1\}\} requires a value/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends no header component for a static text header', async () => {
    state.templateRows = [
      { ...BASE_ROW, header_type: 'text', header_content: 'Order update' },
    ]

    await engineSendTemplate(SEND_ARGS)

    expect(sentTemplate().components).toEqual([BODY_COMPONENT])
  })
})

describe('engineSendTemplate — templates without a header keep their payload', () => {
  it('sends only the body component for a header-less template', async () => {
    state.templateRows = [BASE_ROW]

    await engineSendTemplate(SEND_ARGS)

    expect(sentTemplate()).toEqual({
      name: 'order_update',
      language: { code: 'en_US' },
      components: [BODY_COMPONENT],
    })
  })

  it('sends no components for a fully static template', async () => {
    state.templateRows = [{ ...BASE_ROW, body_text: 'Thanks for your order' }]

    await engineSendTemplate({ ...SEND_ARGS, params: [] })

    expect(sentTemplate()).toEqual({
      name: 'order_update',
      language: { code: 'en_US' },
    })
  })

  it('falls back to the body-only payload when the account has no local row', async () => {
    await engineSendTemplate(SEND_ARGS)

    expect(sentTemplate()).toEqual({
      name: 'order_update',
      language: { code: 'en_US' },
      components: [BODY_COMPONENT],
    })
  })
})

describe('automation sends — account status', () => {
  it.each(['suspended', 'pending', 'cancelled', null])(
    'refuses and calls nothing when the status reads %s',
    async (status) => {
      state.accountStatus = status

      await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(/cannot send/)
      await expect(
        engineSendText({ ...SEND_ARGS, text: 'hello' }),
      ).rejects.toThrow(/cannot send/)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(state.insertedMessage).toBeNull()
    },
  )
})

describe('automation sends — send gate', () => {
  it('refuses a template to an opted-out contact without calling Meta', async () => {
    state.templateRows = [BASE_ROW]
    state.permit = 'contact_opted_out'

    await expect(engineSendTemplate(SEND_ARGS)).rejects.toMatchObject({
      name: 'SendRefusedError',
      message: 'This contact has opted out of messages',
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.insertedMessage).toBeNull()
  })

  it('authorises the exact address with the category of the loaded row', async () => {
    state.templateRows = [BASE_ROW]

    await engineSendTemplate(SEND_ARGS)

    expect(state.rpc).toEqual([
      {
        name: 'authorize_send',
        args: expect.objectContaining({
          p_account_id: 'acct-1',
          p_contact_id: 'ct-1',
          p_phone: '15551234567',
          p_kind: 'template',
          p_category: 'Utility',
          p_source: 'automation',
        }),
      },
    ])
  })

  it.each(['en', 'en_US'])(
    'charges an en_GB send as Marketing when the only row is %s and Utility',
    async (language) => {
      state.templateRows = [{ ...BASE_ROW, language }]

      await engineSendTemplate({ ...SEND_ARGS, language: 'en_GB' })

      expect(state.rpc[0].args).toMatchObject({ p_category: 'Marketing' })
      expect(sentTemplate().language).toEqual({ code: 'en_GB' })
    },
  )

  it('authorises automation buttons with source automation', async () => {
    const { accountId, userId, conversationId, contactId, source } = SEND_ARGS

    await engineSendInteractive({
      accountId,
      userId,
      conversationId,
      contactId,
      source,
      payload: { kind: 'buttons', body: 'pick', buttons: [{ id: 'a', title: 'A' }] },
    })

    expect(state.rpc.map((c) => [c.name, c.args.p_source, c.args.p_kind])).toEqual([
      ['authorize_send', 'automation', 'session'],
    ])
  })
})

describe('engineSendTemplate — language', () => {
  it('sends the language of the row it resolved when the step names none', async () => {
    state.templateRows = [{ ...BASE_ROW, language: 'en' }]
    const args = { ...SEND_ARGS, language: undefined }

    await engineSendTemplate(args)

    expect(sentTemplate().language).toEqual({ code: 'en' })
  })
})
