import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// STOP and START (decision 0007). The opt-out call, the send gate and the
// confirmation are real; the database, Meta and the automatic senders are not.

// The service-role client refuses to start without these. Dummy values:
// `@supabase/supabase-js` is mocked below.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  afterCallbacks: [] as (() => Promise<void> | void)[],
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  /** Every table and function asked for, in order. */
  dbCalls: [] as string[],
  /** What set_contact_opt_out answers, in turn; then as `listed` says. */
  optOut: [] as { data: boolean | null; error: { code: string } | null }[],
  /** Opted-out identities, each with the time of the latest STOP naming it. */
  listed: new Map<string, number>(),
  signed: true,
  signedByAccountApp: true,
  /** The error the next message inserts answer with. */
  insertError: null as { code: string } | null,
  /** The error looking up the business number answers with. */
  configError: null as { code: string } | null,
  send: vi.fn(),
  flows: vi.fn(),
  resume: vi.fn(),
  automations: vi.fn(),
  ai: vi.fn(),
  webhook: vi.fn(),
}))

/**
 * The time rule of migration 088, enough to follow the order of messages. The
 * rule itself is checked in supabase/ci/send-gate-checks.sql.
 */
function setContactOptOut(args: Row) {
  const identities = [args.p_phone, args.p_user_id].filter(Boolean) as string[]
  const at = args.p_message_at ? Date.parse(args.p_message_at as string) : Date.now()
  if (args.p_opted_out) {
    const changed = !identities.some((id) => h.listed.has(id))
    for (const id of identities) h.listed.set(id, Math.max(h.listed.get(id) ?? at, at))
    return { data: changed, error: null }
  }
  if (identities.some((id) => (h.listed.get(id) ?? -Infinity) >= at)) {
    return { data: false, error: null }
  }
  return { data: identities.map((id) => h.listed.delete(id)).some(Boolean), error: null }
}

function makeQuery(table: string) {
  const rows = (h.tables[table] ??= [])
  const filters: ((row: Row) => boolean)[] = []
  let patch: Row | null = null
  let added: Row[] | null = null

  const failure = () => {
    if (table === 'whatsapp_config') return h.configError
    if (table === 'messages' && added) return h.insertError
    return null
  }
  const answer = () => {
    const error = failure()
    return { data: error ? null : run(), error }
  }
  const first = () => {
    const { data, error } = answer()
    return { data: data?.[0] ?? null, error }
  }
  const run = () => {
    if (added) return added
    const matched = rows.filter((row) => filters.every((f) => f(row)))
    if (patch) for (const row of matched) Object.assign(row, patch)
    return matched
  }
  const add = (row: Row) => {
    added = [{ id: `${table}-${rows.length + 1}`, ...row }]
    rows.push(...added)
    return query
  }

  const query = {
    select: () => query,
    order: () => query,
    limit: () => query,
    update: (next: Row) => {
      patch = next
      return query
    },
    insert: add,
    // The unique index on (conversation_id, message_id): a replay adds nothing.
    upsert: (row: Row) => {
      if (rows.some((r) => r.message_id === row.message_id)) {
        added = []
        return query
      }
      if (h.insertError) {
        added = []
        return query
      }
      return add(row)
    },
    eq: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value)
      return query
    },
    is: (column: string, value: unknown) => {
      filters.push((row) => (row[column] ?? null) === value)
      return query
    },
    in: (column: string, values: unknown[]) => {
      filters.push((row) => values.includes(row[column]))
      return query
    },
    maybeSingle: () => Promise.resolve(first()),
    single: () => Promise.resolve(first()),
    then: (resolve: (result: ReturnType<typeof answer>) => unknown) =>
      Promise.resolve(resolve(answer())),
  }
  return query
}

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb)
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, ...init }),
  },
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      h.dbCalls.push(table)
      return makeQuery(table)
    },
    rpc: (name: string, args: Row) => {
      h.dbCalls.push(name)
      h.rpcCalls.push({ name, args })
      if (name === 'set_contact_opt_out') {
        return Promise.resolve(h.optOut.shift() ?? setContactOptOut(args))
      }
      if (name === 'authorize_send') {
        return Promise.resolve({ data: { result: 'ok' }, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
  }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-token',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: h.send,
  sendTemplateMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendReactionMessage: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}))
vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () =>
    h.signed ? { secret: 'app-secret', hasOtherApps: false } : null,
}))
vi.mock('@/lib/whatsapp/app-binding', () => ({
  isSignedByAccountApp: async () => h.signedByAccountApp,
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: async (_db: unknown, accountId: string, phone: string) =>
    h.tables.contacts.find((c) => c.account_id === accountId && c.phone === phone) ?? null,
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/whatsapp/broadcast-recipient-webhook', () => ({
  applyBroadcastRecipientStatus: vi.fn(),
  flagBroadcastReply: vi.fn(),
}))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyMessageStatus: vi.fn(async () => []),
  applyPendingMessageStatuses: vi.fn(),
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.automations,
  resumeAwaitingReply: h.resume,
}))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flows }))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }))

import { POST } from './route'

const PHONE = '15551230000'
const USER_ID = 'US.13491208655302741918'
const OTHER_PHONE = '15559990000'
const OTHER_USER_ID = 'US.99999999999999999999'
const CONFIRMATION = 'You will get no more messages from us. Reply START to resume.'

const contactRow = (id: string, fields: Row = {}) => ({
  id,
  account_id: 'acc-1',
  name: 'Ada',
  phone: PHONE,
  ...fields,
})

const text = (body: string, fields: Row = {}) => ({
  id: 'wamid.IN',
  from: PHONE,
  timestamp: '1700000000',
  type: 'text',
  text: { body },
  ...fields,
})

const tap = (button: Row) => ({
  id: 'wamid.BTN',
  from: PHONE,
  timestamp: '1700000000',
  type: 'button',
  button,
})

const entryFor = (phone: string, userId?: string) => ({
  wa_id: phone,
  user_id: userId,
  profile: { name: 'Ada' },
})

/** The POST alone: what happens before Meta is answered. */
async function receive(messages: Row[], contacts: Row[] = [entryFor(PHONE)]) {
  const value = { metadata: { phone_number_id: 'pn-1' }, contacts, messages }
  const res = await POST(
    new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=stub' },
      body: JSON.stringify({ entry: [{ id: 'waba', changes: [{ field: 'messages', value }] }] }),
    }),
  )
  return res as unknown as { status?: number }
}

const drain = async () => {
  for (const cb of h.afterCallbacks.splice(0)) await cb()
}

async function deliver(messages: Row[], contacts?: Row[]) {
  const res = await receive(messages, contacts)
  await drain()
  return res
}

const FAILED = { data: null, error: { code: 'XX000' } }
const alwaysFails = () => Array.from({ length: 10 }, () => FAILED)

const calls = (name: string) => h.rpcCalls.filter((c) => c.name === name).map((c) => c.args)
const botMessages = () => (h.tables.messages ?? []).filter((m) => m.sender_type === 'bot')
const events = () => h.webhook.mock.calls.map((c) => c[2])

function expectNoAutomaticSender() {
  expect(h.flows).not.toHaveBeenCalled()
  expect(h.resume).not.toHaveBeenCalled()
  expect(h.automations).not.toHaveBeenCalled()
  expect(h.ai).not.toHaveBeenCalled()
}

beforeEach(() => {
  h.tables = {
    accounts: [{ id: 'acc-1', status: 'active' }],
    whatsapp_config: [
      {
        id: 'cfg-1',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone_number_id: 'pn-1',
        access_token: 'enc',
        registered_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    contacts: [contactRow('contact-1')],
    conversations: [{ id: 'conv-1', account_id: 'acc-1', contact_id: 'contact-1' }],
    messages: [],
    flow_runs: [
      { id: 'run', account_id: 'acc-1', contact_id: 'contact-1', status: 'active' },
      { id: 'other-contact', account_id: 'acc-1', contact_id: 'contact-2', status: 'active' },
      { id: 'other-account', account_id: 'acc-2', contact_id: 'contact-1', status: 'active' },
    ],
    automation_pending_executions: [
      { id: 'timer', account_id: 'acc-1', contact_id: 'contact-1', status: 'pending' },
      { id: 'reply', account_id: 'acc-1', contact_id: 'contact-1', status: 'awaiting_reply' },
      { id: 'done', account_id: 'acc-1', contact_id: 'contact-1', status: 'done' },
      { id: 'other-contact', account_id: 'acc-1', contact_id: 'contact-2', status: 'pending' },
      { id: 'other-account', account_id: 'acc-2', contact_id: 'contact-1', status: 'pending' },
    ],
  }
  h.afterCallbacks = []
  h.rpcCalls = []
  h.dbCalls = []
  h.optOut = []
  h.listed = new Map()
  h.signed = true
  h.signedByAccountApp = true
  h.insertError = null
  h.configError = null
  h.send.mockReset().mockResolvedValue({ messageId: 'wamid.OUT' })
  h.flows.mockReset().mockResolvedValue({ consumed: false })
  h.resume.mockReset().mockResolvedValue(false)
  h.automations.mockReset().mockResolvedValue(undefined)
  h.ai.mockReset()
  h.webhook.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

const statuses = (table: string) =>
  Object.fromEntries(h.tables[table].map((r) => [r.id, r.status]))

describe('inbound webhook: STOP', () => {
  it('opts the sender out, confirms once and starts nothing automatic', async () => {
    await deliver([text('STOP', { from_user_id: USER_ID })])

    expect(calls('set_contact_opt_out')).toEqual([
      {
        p_account_id: 'acc-1',
        p_contact_id: 'contact-1',
        p_opted_out: true,
        p_source: 'keyword',
        p_phone: PHONE,
        p_user_id: USER_ID,
        p_message_at: '2023-11-14T22:13:20.000Z',
      },
    ])
    expect(calls('authorize_send')).toEqual([
      expect.objectContaining({
        p_account_id: 'acc-1',
        p_contact_id: 'contact-1',
        p_phone: PHONE,
        p_kind: 'session',
        p_source: 'system',
      }),
    ])
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'plain-token',
      to: PHONE,
      text: CONFIRMATION,
    })
    expect(botMessages()).toEqual([
      expect.objectContaining({
        conversation_id: 'conv-1',
        content_type: 'text',
        content_text: CONFIRMATION,
        message_id: 'wamid.OUT',
        status: 'sent',
      }),
    ])
    expectNoAutomaticSender()
    expect(events()).toEqual(['message.received'])
  })

  it("ends only this contact's active flow run and waiting automation runs", async () => {
    await deliver([text('stop')])

    expect(statuses('flow_runs')).toEqual({
      run: 'cancelled',
      'other-contact': 'active',
      'other-account': 'active',
    })
    expect(h.tables.flow_runs[0]).toMatchObject({ end_reason: 'contact_opted_out' })
    expect(statuses('automation_pending_executions')).toEqual({
      timer: 'expired',
      reply: 'expired',
      done: 'done',
      'other-contact': 'pending',
      'other-account': 'pending',
    })
  })

  it('sends no second confirmation when the state did not change', async () => {
    h.optOut = [{ data: false, error: null }]

    await deliver([text('STOP')])

    expect(calls('set_contact_opt_out')).toHaveLength(1)
    expect(h.send).not.toHaveBeenCalled()
    expectNoAutomaticSender()
  })

  it('is recorded for a suspended account, which sends nothing', async () => {
    h.tables.accounts[0].status = 'suspended'

    await deliver([text('STOP')])

    expect(calls('set_contact_opt_out')).toHaveLength(1)
    expect(calls('authorize_send')).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
    expect(events()).toEqual([])
    expectNoAutomaticSender()
  })

  it('records a redelivery again, and sends no second confirmation', async () => {
    await deliver([text('STOP')])
    h.optOut = [{ data: false, error: null }]
    await deliver([text('STOP')])

    expect(calls('set_contact_opt_out')).toHaveLength(2)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(events()).toEqual(['message.received'])
    expectNoAutomaticSender()
  })

  it('records a redelivered STOP even after a state change, but confirms nothing', async () => {
    await deliver([text('STOP')])
    // As after a later START: recording it again changes the state.
    h.optOut = [{ data: true, error: null }]
    await deliver([text('STOP')])

    expect(calls('set_contact_opt_out')).toHaveLength(2)
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['labelled STOP', { text: 'STOP', payload: 'STOP' }],
    ['labelled STOP with another payload', { text: 'Stop', payload: 'btn_1' }],
    ['with the payload STOP', { text: 'No more offers', payload: 'STOP' }],
    ['with only a payload', { payload: 'STOP' }],
  ])('works from a template quick-reply button %s', async (_name, button) => {
    await deliver([tap(button)])

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_opted_out: true, p_phone: PHONE }),
    ])
    expectNoAutomaticSender()
  })

  it('leaves "please stop calling" an ordinary message', async () => {
    await deliver([text('please stop calling')])

    expect(calls('set_contact_opt_out')).toEqual([])
    expect(h.flows).toHaveBeenCalledTimes(1)
    expect(h.ai).toHaveBeenCalledTimes(1)
    expect(statuses('flow_runs').run).toBe('active')
  })

  it('still delivers the customer webhook when the confirmation fails', async () => {
    h.send.mockRejectedValue(new Error(`to ${PHONE} failed`))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(200)
    expect(botMessages()).toEqual([])
    expect(events()).toEqual(['message.received'])
    expect(JSON.stringify(log.mock.calls)).not.toContain(PHONE)
  })

  it('confirms to the user id of a sender without a phone number', async () => {
    h.tables.contacts = [contactRow('contact-1', { phone: '', wa_user_id: USER_ID })]

    await deliver(
      [text('STOP', { from: undefined, from_user_id: USER_ID })],
      [{ user_id: USER_ID, profile: { name: 'Ada' } }],
    )

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_phone: null, p_user_id: USER_ID }),
    ])
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ to: USER_ID }))
  })
})

describe('inbound webhook: a STOP is saved before Meta is answered', () => {
  it('records it, and ends what is waiting, before the answer', async () => {
    const res = await receive([text('STOP')])

    expect(res.status).toBe(200)
    expect(calls('set_contact_opt_out')).toHaveLength(1)
    expect(statuses('flow_runs').run).toBe('cancelled')
    expect(h.tables.messages).toEqual([])
    expect(h.send).not.toHaveBeenCalled()

    await drain()

    expect(calls('set_contact_opt_out')).toHaveLength(1)
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('asks the database for nothing before the answer to an ordinary message', async () => {
    await receive([text('hello')])

    expect(h.dbCalls).toEqual([])
  })

  it('tries again, and confirms once', async () => {
    h.optOut = [FAILED]
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(200)
    expect(calls('set_contact_opt_out')).toHaveLength(2)
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('answers 500 after three failures, having ended what was waiting', async () => {
    h.optOut = alwaysFails()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(500)
    expect(calls('set_contact_opt_out')).toHaveLength(3)
    expect(statuses('flow_runs').run).toBe('cancelled')
    expect(statuses('automation_pending_executions')).toMatchObject({
      timer: 'expired',
      reply: 'expired',
    })
    expect(h.tables.messages).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
    expect(events()).toEqual([])
    expectNoAutomaticSender()
    expect(log.mock.calls).toEqual(
      Array(3).fill(['[webhook] opt-out record failed:', 'Error (XX000)']),
    )
  })

  const twoStops = (): [Row[], Row[]] => [
    [text('STOP', { id: 'wamid.1' }), text('STOP', { id: 'wamid.2', from: OTHER_PHONE })],
    [entryFor(PHONE), entryFor(OTHER_PHONE)],
  ]

  it('still confirms the STOP it saved when another cannot be, and answers 500', async () => {
    h.optOut = [{ data: true, error: null }, FAILED, FAILED, FAILED]
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver(...twoStops())

    expect(res.status).toBe(500)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ to: PHONE, text: CONFIRMATION }))
    expect(botMessages()).toHaveLength(1)
    // Nothing else of the delivery is processed.
    expect(h.tables.messages.filter((m) => m.sender_type === 'customer')).toEqual([])
    expect(events()).toEqual([])
    expectNoAutomaticSender()
  })

  it.each(['suspended', 'unchanged'])('confirms nothing before a 500 when %s', async (why) => {
    if (why === 'suspended') h.tables.accounts[0].status = 'suspended'
    h.optOut = [{ data: why !== 'unchanged', error: null }, FAILED, FAILED, FAILED]
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver(...twoStops())

    expect(res.status).toBe(500)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('records it when Meta delivers it again after a 500', async () => {
    h.optOut = [FAILED, FAILED, FAILED]
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await deliver([text('STOP')])

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(200)
    expect(calls('set_contact_opt_out')).toHaveLength(4)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.tables.messages).toHaveLength(2)
  })

  it('answers 500 when the business number cannot be looked up', async () => {
    h.configError = { code: 'XX000' }
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(500)
    expect(calls('set_contact_opt_out')).toEqual([])
  })

  it('is recorded even when the message cannot be stored', async () => {
    h.insertError = { code: 'XX000' }
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await deliver([text('STOP')])

    expect(calls('set_contact_opt_out')).toHaveLength(1)
  })

  it('creates the contact of a first-time sender', async () => {
    h.tables.contacts = []

    await receive([text('STOP')])

    expect(h.tables.contacts).toHaveLength(1)
    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_contact_id: h.tables.contacts[0].id, p_phone: PHONE }),
    ])
  })

  it('stores nothing for a cancelled account', async () => {
    h.tables.accounts[0].status = 'cancelled'
    h.tables.contacts = []

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(200)
    expect(h.tables.contacts).toEqual([])
    expect(calls('set_contact_opt_out')).toEqual([])
  })

  it('is not undone by an earlier START in the same delivery', async () => {
    await deliver([
      text('START', { id: 'wamid.1', timestamp: '1700000000' }),
      text('STOP', { id: 'wamid.2', timestamp: '1700000001' }),
    ])

    // The START is asked for, and the database ignores it as the older one.
    expect(calls('set_contact_opt_out').map((c) => c.p_opted_out)).toEqual([true, false])
    expect(h.listed.has(PHONE)).toBe(true)
  })

  it('lets a later START in the same delivery opt back in', async () => {
    await deliver([
      text('STOP', { id: 'wamid.1', timestamp: '1700000000' }),
      text('START', { id: 'wamid.2', timestamp: '1700000001' }),
    ])

    expect(calls('set_contact_opt_out').map((c) => c.p_opted_out)).toEqual([true, false])
    expect(h.listed.has(PHONE)).toBe(false)
  })
})

describe('inbound webhook: the time a STOP or START was sent', () => {
  const stop = () => text('STOP', { id: 'wamid.stop', timestamp: '1700000100' })
  const start = (timestamp: string) => text('START', { id: 'wamid.start', timestamp })

  it('is not undone by an older START from another delivery', async () => {
    await deliver([stop()])
    await deliver([start('1700000050')])

    expect(calls('set_contact_opt_out').map((c) => c.p_message_at)).toEqual([
      '2023-11-14T22:15:00.000Z',
      '2023-11-14T22:14:10.000Z',
    ])
    expect(h.listed.has(PHONE)).toBe(true)
    // The STOP's confirmation only.
    expect(h.send).toHaveBeenCalledTimes(1)
    expectNoAutomaticSender()
  })

  it('is undone by a newer START', async () => {
    await deliver([stop()])
    await deliver([start('1700000200')])

    expect(h.listed.has(PHONE)).toBe(false)
  })

  it.each(['', 'soon', '0', '9'.repeat(20)])(
    'records a STOP with the timestamp %j without a time, and ignores such a START',
    async (timestamp) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})

      await deliver([text('STOP', { id: 'wamid.a', timestamp })])
      await deliver([text('START', { id: 'wamid.b', timestamp })])

      expect(calls('set_contact_opt_out')).toEqual([
        expect.objectContaining({ p_opted_out: true, p_message_at: null }),
      ])
      expect(h.listed.has(PHONE)).toBe(true)
    },
  )
})

describe('inbound webhook: a delivery that is not accepted records nothing', () => {
  it('answers 401 to a bad signature', async () => {
    h.signed = false
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(401)
    expect(h.dbCalls).toEqual([])
  })

  it('answers 200 when the signing app cannot be confirmed for the number', async () => {
    h.signedByAccountApp = false

    const res = await deliver([text('STOP')])

    expect(res.status).toBe(200)
    expect(calls('set_contact_opt_out')).toEqual([])
    expect(h.tables.messages).toEqual([])
  })
})

describe('inbound webhook: STOP on a reply button or list row', () => {
  const reply = (kind: 'button_reply' | 'list_reply', title: string) => ({
    id: 'wamid.INT',
    from: PHONE,
    timestamp: '1700000000',
    type: 'interactive',
    interactive: { type: kind, [kind]: { id: 'opt_1', title } },
  })

  it.each(['button_reply', 'list_reply'] as const)('opts out from a %s titled STOP', async (kind) => {
    await deliver([reply(kind, 'Stop')])

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_opted_out: true, p_phone: PHONE }),
    ])
    expect(h.send).toHaveBeenCalledTimes(1)
    expectNoAutomaticSender()
  })

  it.each(['button_reply', 'list_reply'] as const)('never opts in from a %s titled START', async (kind) => {
    await deliver([reply(kind, 'START')])

    expect(calls('set_contact_opt_out')).toEqual([])
    expect(h.flows).toHaveBeenCalledTimes(1)
  })
})

describe('inbound webhook: START', () => {
  it('clears the opt-out, sends nothing and starts nothing automatic', async () => {
    await deliver([text('start', { from_user_id: USER_ID })])

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_opted_out: false, p_phone: PHONE, p_user_id: USER_ID }),
    ])
    expect(h.send).not.toHaveBeenCalled()
    expect(statuses('flow_runs').run).toBe('active')
    expectNoAutomaticSender()
    expect(events()).toEqual(['message.received'])
  })

  it('does nothing on a redelivery', async () => {
    await deliver([text('START')])
    await deliver([text('START')])

    expect(calls('set_contact_opt_out')).toHaveLength(1)
  })

  it('is tried once when recording fails, and starts nothing', async () => {
    h.optOut = alwaysFails()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await deliver([text('START')])

    expect(res.status).toBe(200)
    expect(calls('set_contact_opt_out')).toHaveLength(1)
    expectNoAutomaticSender()
    expect(log.mock.calls).toEqual([['[webhook] opt-out record failed:', 'Error (XX000)']])
  })

  it('is not read from the hidden payload of a button that says something else', async () => {
    await deliver([tap({ text: 'Yes', payload: 'START' })])

    expect(calls('set_contact_opt_out')).toEqual([])
  })

  it('never passes the identities stored on the contact row', async () => {
    h.tables.contacts = [contactRow('contact-1', { wa_user_id: OTHER_USER_ID })]

    await deliver([text('START')])

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_phone: PHONE, p_user_id: null }),
    ])
  })
})

describe('inbound webhook: a contact entry that is not the sender’s', () => {
  beforeEach(() => {
    h.tables.contacts = [
      contactRow('contact-1', { wa_user_id: USER_ID }),
      contactRow('contact-2', { phone: OTHER_PHONE }),
    ]
  })

  it('never clears or relabels the other person', async () => {
    await deliver(
      [text('START', { from: OTHER_PHONE })],
      [entryFor(PHONE, USER_ID)],
    )

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({
        p_contact_id: 'contact-2',
        p_phone: OTHER_PHONE,
        p_user_id: null,
      }),
    ])
    expect(h.tables.contacts[1].wa_user_id).toBeUndefined()
  })

  it('takes the user id from the entry of the sender, wherever it is listed', async () => {
    await deliver(
      [text('STOP', { from: OTHER_PHONE })],
      [entryFor(PHONE, USER_ID), entryFor(OTHER_PHONE, OTHER_USER_ID)],
    )

    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({ p_phone: OTHER_PHONE, p_user_id: OTHER_USER_ID }),
    ])
    expect(h.tables.contacts[1].wa_user_id).toBe(OTHER_USER_ID)
  })

  it('gives a sender without a phone number nothing of the other person’s', async () => {
    await deliver(
      [text('START', { from: undefined, from_user_id: OTHER_USER_ID })],
      [entryFor(PHONE, USER_ID)],
    )

    const [made] = h.tables.contacts.slice(2)
    expect(made).toMatchObject({ phone: '', wa_user_id: OTHER_USER_ID })
    expect(calls('set_contact_opt_out')).toEqual([
      expect.objectContaining({
        p_contact_id: made.id,
        p_phone: null,
        p_user_id: OTHER_USER_ID,
      }),
    ])
  })
})
