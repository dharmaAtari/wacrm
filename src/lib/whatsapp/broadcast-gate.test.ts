import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { OPTED_OUT_ERROR, UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'
import type { MessageTemplate } from '@/types'
import { createBroadcast, deliverBroadcast, type BroadcastPlan } from './broadcast-core'
import { planBroadcastResume } from './broadcast-resume'
import { oneVariableTemplate, PERIOD, quotaFake, releasedArgs } from './quota-fake.test-helper'

const h = vi.hoisted(() => ({ db: null as unknown, send: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: h.send,
}))
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: async (
    _db: unknown,
    _account: string,
    _user: string,
    { phone }: { phone: string },
  ) => ({ id: `c${phone.slice(-1)}` }),
}))

let fake: ReturnType<typeof quotaFake>
const use = (tables: Record<string, unknown> = {}) => {
  fake = quotaFake(tables)
  h.db = fake.db
  return fake.db as unknown as SupabaseClient
}

beforeEach(() => {
  h.send.mockReset().mockImplementation(async ({ onRequest }) => {
    onRequest()
    return { messageId: 'wamid.1' }
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const config = { phone_number_id: 'pn-1', access_token: 'tok' }

const create = (db: SupabaseClient, ...phones: string[]) =>
  createBroadcast(db, 'acc-1', 'user-1', {
    templateName: 't',
    recipients: phones.map((to) => ({ to })),
  })

const plan = (count: number): BroadcastPlan => ({
  broadcastId: 'b-1',
  accountId: 'acc-1',
  templateName: 't',
  templateLanguage: 'en_GB',
  phoneNumberId: 'pn-1',
  accessToken: 'token',
  templateRow: { ...oneVariableTemplate, body_text: 'Hi' } as MessageTemplate,
  planned: Array.from({ length: count }, (_, i) => ({
    recipientRowId: `r-${i}`,
    contactId: `c-${i}`,
    phone: `1555000000${i}`,
    params: [],
  })),
  rejected: 0,
  quotaPeriod: PERIOD,
})

const recipientWrites = () =>
  fake.state.updates.flatMap((u, i) =>
    u.table === 'broadcast_recipients'
      ? [[fake.state.updateFilters[i][0][1], u.row.status, u.row.error_message]]
      : [],
  )
const broadcastWrites = () =>
  fake.state.updates.filter((u) => u.table === 'broadcasts').map((u) => u.row.status)

const deliver = (count: number) =>
  deliverBroadcast(fake.db as unknown as SupabaseClient, plan(count), async () => true)

describe('createBroadcast and opted-out contacts', () => {
  it('neither charges nor plans them, and counts them', async () => {
    const db = use({ whatsapp_config: config, contacts: [{ id: 'c2' }] })
    fake.state.rpcResult = {
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    }

    const created = await create(db, '+15550000001', '+15550000002')

    expect(created.optedOut).toBe(1)
    expect(created.planned.map((p) => p.contactId)).toEqual(['c1'])
    expect(fake.state.reserved).toEqual([{ p_account_id: 'acc-1', p_n: 1 }])
  })

  it('refuses with 400 when every recipient has opted out', async () => {
    const db = use({ whatsapp_config: config, contacts: [{ id: 'c1' }, { id: 'c2' }] })

    await expect(create(db, '+15550000001', '+15550000002')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('opted out'),
    })
    expect(fake.state.reserved).toEqual([])
    expect(fake.state.rpcs).toEqual([])
  })
})

describe('deliverBroadcast through the send gate', () => {
  it('asks once for each recipient, as a prepaid broadcast', async () => {
    use()
    h.send.mockImplementationOnce(async () => {
      throw new Error('Recipient phone number not in allowed list')
    })

    await deliver(2)

    expect(fake.state.asked).toEqual(
      [0, 1].map((i) => ({
        p_account_id: 'acc-1',
        p_contact_id: `c-${i}`,
        p_phone: `1555000000${i}`,
        p_kind: 'template',
        p_category: 'Marketing',
        p_source: 'broadcast',
        p_prepaid: true,
      })),
    )
    expect(h.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ language: 'en_GB', accountId: 'acc-1' }),
    )
  })

  it('sends en_GB with an en_US Utility row, asking the gate as Marketing', async () => {
    use()

    await deliverBroadcast(
      fake.db as unknown as SupabaseClient,
      {
        ...plan(1),
        templateRow: {
          name: 't',
          category: 'Utility',
          language: 'en_US',
          meta_template_id: 'meta-1',
          body_text: 'Hi',
        } as MessageTemplate,
      },
      async () => true,
    )

    expect(fake.state.asked[0]).toMatchObject({ p_category: 'Marketing' })
    expect(recipientWrites()).toEqual([['r-0', 'sent', null]])
  })

  it('marks one who opted out after planning, and gives the unit back', async () => {
    use()
    fake.state.permit = (args) => ({
      result: args.p_contact_id === 'c-1' ? 'contact_opted_out' : 'ok',
    })

    await deliver(3)

    expect(h.send).toHaveBeenCalledTimes(2)
    expect(recipientWrites()).toEqual([
      ['r-0', 'sent', null],
      ['r-1', 'failed', OPTED_OUT_ERROR],
      ['r-2', 'sent', null],
    ])
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 1)])
  })

  it('leaves the rest pending on a suspension and releases them once', async () => {
    use()
    fake.state.permit = () =>
      fake.state.asked.length > 1
        ? { result: 'account_not_writable', status: 'suspended' }
        : { result: 'ok' }

    await deliver(4)

    expect(fake.state.asked).toHaveLength(2)
    expect(recipientWrites()).toEqual([['r-0', 'sent', null]])
    expect(broadcastWrites()).toEqual(['failed'])
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 3)])
  })

  it('stops with the recipient pending when the gate cannot answer', async () => {
    use()
    fake.state.permit = () => {
      if (fake.state.asked.length > 1) throw new Error('database down')
      return { result: 'ok' }
    }

    await deliver(3)

    expect(recipientWrites()).toEqual([['r-0', 'sent', null]])
    expect(broadcastWrites()).toEqual([])
    expect(fake.state.released).toEqual([releasedArgs('acc-1', 2)])
  })

  it('keeps an unknown delivery as it is', async () => {
    use()
    const { MetaUnknownDeliveryError } = await import('@/lib/errors')
    h.send.mockImplementation(async ({ onRequest }) => {
      onRequest()
      throw new MetaUnknownDeliveryError('reset')
    })

    await deliver(1)

    expect(recipientWrites()).toEqual([['r-0', 'failed', UNKNOWN_DELIVERY_ERROR]])
    expect(fake.state.released).toEqual([])
  })
})

describe('planBroadcastResume and opted-out contacts', () => {
  const row = (id: string, opted_out_at: string | null) => ({
    id,
    contact_id: `c-${id}`,
    template_params: [],
    contact: { phone: '+15551234567', opted_out_at },
  })
  const tables = (rows: unknown[]) => ({
    broadcasts: { id: 'b-1', template_name: 't', template_language: 'en_US' },
    broadcast_recipients: rows,
    whatsapp_config: config,
    message_templates: [],
  })

  it('marks an opted-out row and does not plan it', async () => {
    const db = use(tables([row('r1', null), row('r2', '2027-01-01')]))

    const { plan: resumed } = await planBroadcastResume(db, 'acc-1', 'b-1', 'pending')

    expect(resumed.planned.map((p) => p.recipientRowId)).toEqual(['r1'])
    expect(fake.state.updates.map((u) => u.row)).toEqual([
      { status: 'failed', error_message: OPTED_OUT_ERROR },
    ])
    expect(fake.state.updateFilters[0]).toEqual([['id', ['r2']]])
  })

  /** Recipient rows that keep their status, unlike the fixed rows of the fake. */
  const statefulRows = (rows: Record<string, unknown>[]) => {
    const from = fake.db.from
    fake.db.from = (table: string) => {
      if (table !== 'broadcast_recipients') return from(table)
      const wanted: ((row: Record<string, unknown>) => boolean)[] = []
      let patch: Record<string, unknown> | null = null
      const chain: Record<string, unknown> = {}
      for (const name of ['select', 'or', 'order', 'range']) chain[name] = () => chain
      chain.eq = (column: string, value: unknown) => {
        if (column === 'status') wanted.push((row) => row.status === value)
        return chain
      }
      chain.in = (column: string, values: unknown[]) => {
        wanted.push((row) => values.includes(row[column]))
        return chain
      }
      chain.update = (values: Record<string, unknown>) => ((patch = values), chain)
      chain.then = (resolve: (r: unknown) => unknown) => {
        const hit = rows.filter((row) => wanted.every((test) => test(row)))
        if (patch) for (const row of hit) Object.assign(row, patch)
        return resolve({ data: hit, count: hit.length, error: null })
      }
      return chain
    }
  }

  const pending = (id: string, opted_out_at: string | null) => ({
    ...row(id, opted_out_at),
    status: 'pending',
  })
  const noPhone = (id: string) => ({ ...pending(id, null), contact: null })
  const sent = { ...row('r0', null), status: 'sent' }

  it.each<[string, Record<string, unknown>[], string]>([
    ['had all opted out', [pending('r1', '2027-01-01')], 'failed'],
    ['had no usable phone', [noPhone('r1')], 'failed'],
    ['opted out, after others were sent', [sent, pending('r1', '2027-01-01')], 'sent'],
    ['had no usable phone, after others were sent', [sent, noPhone('r1')], 'sent'],
  ])('settles a campaign whose last rows %s', async (_name, rows, status) => {
    const stored = rows.map((r) => ({ ...r }))
    const db = use(tables([]))
    statefulRows(stored)

    await expect(planBroadcastResume(db, 'acc-1', 'b-1', 'pending')).rejects.toMatchObject({
      code: 'nothing_to_resume',
    })

    expect(broadcastWrites()).toEqual([status])
  })

  const stopped = (rows: unknown[]) => ({
    ...tables(rows),
    broadcasts: { id: 'b-1', template_name: 't', template_language: 'en_US', status: 'failed' },
  })

  it.each<[string, Record<string, unknown>[], string, number]>([
    ['opted out, after others were sent', [sent, pending('r1', '2027-01-01')], 'sent', 1],
    ['all opted out', [pending('r1', '2027-01-01'), pending('r2', '2027-01-01')], 'failed', 2],
    ['none left to drop', [sent], 'sent', 0],
  ])('gives a stopped campaign its final status when its rows are %s', async (_name, rows, status, optedOut) => {
    const db = use(stopped([]))
    statefulRows(rows.map((r) => ({ ...r })))

    await expect(planBroadcastResume(db, 'acc-1', 'b-1', 'pending')).rejects.toMatchObject({
      code: 'nothing_to_resume',
      optedOut,
    })

    expect(broadcastWrites()).toEqual([status])
    expect(fake.state.updateFilters.at(-1)).toEqual([
      ['id', 'b-1'],
      ['account_id', 'acc-1'],
      ['status', 'failed'],
    ])
  })

  it('leaves a stopped campaign with recipients pending as it is', async () => {
    const db = use(stopped([]))
    statefulRows([pending('r1', null)])

    await expect(planBroadcastResume(db, 'acc-1', 'b-1', 'failed')).rejects.toMatchObject({
      code: 'nothing_to_resume',
    })

    expect(broadcastWrites()).toEqual([])
  })

  it('leaves a failed campaign that has no recipients as it is', async () => {
    const db = use(stopped([]))
    statefulRows([])

    await expect(planBroadcastResume(db, 'acc-1', 'b-1', 'pending')).rejects.toMatchObject({
      code: 'nothing_to_resume',
    })

    expect(broadcastWrites()).toEqual([])
  })

  it('counts the opted-out recipients of a pass that still sends', async () => {
    const db = use(tables([row('r1', null), row('r2', '2027-01-01')]))

    const resumed = await planBroadcastResume(db, 'acc-1', 'b-1', 'pending')

    expect(resumed.optedOut).toBe(1)
  })
})
