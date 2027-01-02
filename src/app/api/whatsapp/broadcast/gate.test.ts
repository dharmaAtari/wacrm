import { beforeEach, describe, expect, it, vi } from 'vitest'

import { OPTED_OUT_ERROR } from '@/lib/broadcast-retry'
import { quotaFake, releasedArgs } from '@/lib/whatsapp/quota-fake.test-helper'

const h = vi.hoisted(() => ({ db: null as unknown, send: vi.fn() }))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireWritable: async () => ({ accountId: 'acc-1', userId: 'user-1', supabase: h.db }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({ success: true }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: h.send,
}))

import { POST } from './route'

let fake: ReturnType<typeof quotaFake>
const use = (tables: Record<string, unknown> = {}) => {
  fake = quotaFake({ whatsapp_config: { phone_number_id: '1', access_token: 'x' }, ...tables })
  h.db = fake.db
}

const send = (phones: string[]) =>
  POST(
    new Request('http://t/api/whatsapp/broadcast', {
      method: 'POST',
      body: JSON.stringify({ template_name: 't', phone_numbers: phones }),
    }),
  )

beforeEach(() => {
  use()
  h.send.mockReset().mockImplementation(async ({ onRequest }) => {
    onRequest()
    return { messageId: 'wamid.1' }
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /api/whatsapp/broadcast through the send gate', () => {
  it('refuses a listed number with no contact row, and gives the unit back', async () => {
    fake.state.permit = (args) => ({
      result: args.p_phone === '15550000001' ? 'contact_opted_out' : 'ok',
    })

    const body = await (await send(['+1 555 000 0001', '+15550000002'])).json()

    expect(fake.state.asked[0]).toEqual({
      p_account_id: 'acc-1',
      p_contact_id: null,
      p_phone: '15550000001',
      p_kind: 'template',
      p_category: null,
      p_source: 'broadcast',
      p_prepaid: true,
    })
    expect(body.results[0]).toEqual({
      phone: '+1 555 000 0001',
      status: 'failed',
      error: OPTED_OUT_ERROR,
    })
    expect(body).toMatchObject({ sent: 1, failed: 1 })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 1)])
  })

  it('sends en_GB with only an en Utility row, asking the gate as Marketing', async () => {
    use({
      message_templates: [
        {
          id: 'tpl-1',
          user_id: 'user-1',
          name: 't',
          language: 'en',
          category: 'Utility',
          meta_template_id: 'meta-1',
          body_text: 'Hi',
        },
      ],
    })

    const body = await (
      await POST(
        new Request('http://t/api/whatsapp/broadcast', {
          method: 'POST',
          body: JSON.stringify({
            template_name: 't',
            template_language: 'en_GB',
            phone_numbers: ['+15550000001'],
          }),
        }),
      )
    ).json()

    expect(fake.state.asked[0]).toMatchObject({ p_category: 'Marketing' })
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ language: 'en_GB' }))
    expect(body).toMatchObject({ sent: 1, failed: 0 })
  })

  it('names the contact of a number that has one', async () => {
    use({ contacts: [{ id: 'c1', phone_normalized: '15550000001' }] })

    await send(['+15550000001', '+15550000002'])

    expect(fake.state.asked.map((a) => a.p_contact_id)).toEqual(['c1', null])
  })

  it.each([
    [
      'answers an error',
      async () => ({ data: null, error: { code: '57014', message: 'secret_table' } }),
    ],
    [
      'throws',
      async () => {
        throw new Error('secret_table')
      },
    ],
  ])('reports everyone as not sent when the contact lookup %s', async (_name, answer) => {
    const from = fake.db.from
    fake.db.from = (table: string) => {
      const chain = from(table)
      // The lookup ends at its `in`.
      if (table === 'contacts') chain.in = () => answer()
      return chain
    }

    const res = await send(['+15550000001', '+15550000002'])
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ total: 2, sent: 0, failed: 0 })
    expect(body.results.map((r: { phone: string; status: string }) => [r.phone, r.status])).toEqual([
      ['+15550000001', 'not_sent'],
      ['+15550000002', 'not_sent'],
    ])
    expect(JSON.stringify(body)).not.toContain('secret')
    expect(h.send).not.toHaveBeenCalled()
    expect(fake.state.asked).toEqual([])
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })

  it('stops as not sent when the gate cannot answer, without naming the error', async () => {
    fake.state.permit = () => {
      if (fake.state.asked.length > 1) throw new Error('secret database text')
      return { result: 'ok' }
    }

    const body = await (await send(['+15550000001', '+15550000002', '+15550000003'])).json()

    expect(body.results.map((r: { status: string }) => r.status)).toEqual([
      'sent',
      'not_sent',
      'not_sent',
    ])
    expect(JSON.stringify(body)).not.toContain('secret')
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })
})
