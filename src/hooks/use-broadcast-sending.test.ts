import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usageBody } from '@/lib/account-state/usage.test-helper'
import en from '../../messages/en.json'
import es from '../../messages/es.json'
import ko from '../../messages/ko.json'
import pt from '../../messages/pt.json'
import { UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'

// There is no DOM here: React's state and the auth context are stubbed so the
// hook can be called as a plain function.
const h = vi.hoisted(() => ({
  contacts: [] as { id: string; phone: string }[],
  /** Answers of the send route, by phone; 'sent' for the rest. */
  answers: {} as Record<string, { status: string; error?: string }>,
  writes: [] as { table: string; op: string; values: unknown; id?: unknown }[],
  requests: [] as string[],
  usage: null as unknown,
  sendStatus: [] as number[],
  existing: [] as { id: string; phone: string; opted_out_at?: string }[],
  excluded: new Set<string>(),
  /** Makes this recipient update throw, counting from 1. */
  failUpdate: 0,
  broadcastError: null as { message: string } | null,
  lease: { status: 'held', lease: 'lease-1' } as Record<string, string>,
  renewal: { status: 'held', lease: 'lease-1' } as Record<string, string>,
  /** What `/api/account/state` reads; null when it cannot be read. */
  accountStatus: 'active' as string | null,
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => [initial, () => {}],
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acc-1' }) }))
vi.mock('@/lib/broadcast-audience', () => ({
  resolveAudienceContacts: async (
    _db: unknown,
    audience: { type: string; csvContacts?: unknown[] },
    resolveCsv: (rows: unknown[]) => Promise<unknown>,
  ) =>
    audience.type === 'csv'
      ? ((await resolveCsv(audience.csvContacts ?? [])) as { id: string }[]).filter(
          (contact) => !h.excluded.has(contact.id),
        )
      : h.contacts,
  fetchTaggedContactIds: async () => h.excluded,
}))
vi.mock('@/lib/whatsapp/broadcast-delivery-lease', () => ({
  acquireWizardDeliveryLease: async () => h.lease,
  renewWizardDeliveryLease: async () => h.renewal,
}))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-1' } } } }) },
    from: (table: string) => {
      const rows = () =>
        h.contacts.map((contact) => ({
          id: `r-${contact.id}`,
          template_params: [],
          contact,
        }))
      const chain: Record<string, unknown> = {}
      for (const name of ['select', 'is', 'in', 'order']) chain[name] = () => chain
      chain.eq = (column: string, value: unknown) => {
        const write = h.writes.at(-1)
        if (column === 'id' && write?.op === 'update') write.id = value
        return chain
      }
      for (const op of ['insert', 'update']) {
        chain[op] = (values: unknown) => {
          h.writes.push({ table, op, values })
          if (table === 'broadcast_recipients' && op === 'update') {
            const count = h.writes.filter((w) => w.table === table && w.op === op).length
            if (count === h.failUpdate) throw new Error('raw database text')
          }
          return chain
        }
      }
      const pages: Record<string, () => unknown[]> = {
        broadcast_recipients: rows,
        contacts: () => h.existing,
      }
      chain.range = async (from: number) => ({
        data: from === 0 ? (pages[table]?.() ?? []) : [],
        error: null,
      })
      chain.single = async () =>
        h.broadcastError
          ? { data: null, error: h.broadcastError }
          : { data: { id: 'b-1' }, error: null }
      chain.then = (resolve: (r: unknown) => unknown) => resolve({ data: null, error: null })
      return chain
    },
  }),
}))

// Not named `use…`: it runs outside a component here.
import { useBroadcastSending as broadcastSending } from './use-broadcast-sending'

const send = () =>
  broadcastSending().createAndSendBroadcast({
    name: 'Launch',
    template: { name: 'hello', language: 'en_US' } as never,
    audience: { type: 'all' },
    variables: {},
  })

const recipientUpdates = () =>
  h.writes.filter((w) => w.table === 'broadcast_recipients' && w.op === 'update')

const refusal = "This send does not fit in the plan's limit of 500 broadcast recipients."

beforeEach(() => {
  h.contacts = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, phone: `+1555${i}` }))
  h.writes = []
  h.requests = []
  h.answers = {}
  h.usage = usageBody()
  h.sendStatus = []
  h.existing = []
  h.excluded = new Set()
  h.failUpdate = 0
  h.broadcastError = null
  h.lease = { status: 'held', lease: 'lease-1' }
  h.renewal = { status: 'held', lease: 'lease-1' }
  h.accountStatus = 'active'
  vi.useFakeTimers()
  let sends = 0
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    h.requests.push(url)
    if (url === '/api/account/usage') {
      return h.usage
        ? new Response(JSON.stringify(h.usage))
        : new Response('{}', { status: 500 })
    }
    if (url === '/api/account/state') {
      return h.accountStatus
        ? new Response(JSON.stringify({ status: h.accountStatus }))
        : new Response('{}', { status: 500 })
    }
    const status = h.sendStatus[sends++] ?? 200
    const recipients = JSON.parse(init!.body!).recipients as { phone: string }[]
    return new Response(
      JSON.stringify(
        status === 200
          ? {
              results: recipients.map((r) => ({
                phone: r.phone,
                ...(h.answers[r.phone] ?? { status: 'sent' }),
              })),
            }
          : { error: refusal, code: 'plan_limit_broadcast_recipients' },
      ),
      { status },
    )
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function run() {
  const outcome = send()
  outcome.catch(() => {})
  await vi.runAllTimersAsync()
  return outcome
}

const sendCalls = () => h.requests.filter((u) => u === '/api/whatsapp/broadcast').length

describe('the broadcast wizard and the plan quota', () => {
  it('creates nothing when the audience is over the remaining quota', async () => {
    h.usage = usageBody({ broadcast_recipients: { used: 480, limit: 500, period: 'month' } })

    await expect(run()).rejects.toThrow(`${refusal} 20 recipients are left.`)

    expect(h.writes).toEqual([])
    expect(sendCalls()).toBe(0)
  })

  it('adds no contacts for a CSV audience that is over the quota', async () => {
    h.contacts = []
    h.usage = usageBody({ broadcast_recipients: { used: 499, limit: 500, period: 'month' } })

    const outcome = broadcastSending().createAndSendBroadcast({
      name: 'Launch',
      template: { name: 'hello', language: 'en_US' } as never,
      audience: {
        type: 'csv',
        csvContacts: [{ phone: '+15550001' }, { phone: '+15550002' }],
      },
      variables: {},
    })

    await expect(outcome).rejects.toThrow(`${refusal} 1 recipient is left.`)
    expect(h.writes).toEqual([])
  })

  // Three CSV rows: two are contacts already, one of them in an excluded tag.
  const sendCsvWithExclusion = async (remaining: number) => {
    h.existing = [
      { id: 'a', phone: '+15550001' },
      { id: 'b', phone: '+15550002' },
    ]
    h.excluded = new Set(['a'])
    h.usage = usageBody({
      broadcast_recipients: { used: 500 - remaining, limit: 500, period: 'month' },
    })
    const outcome = broadcastSending().createAndSendBroadcast({
      name: 'Launch',
      template: { name: 'hello', language: 'en_US' } as never,
      audience: {
        type: 'csv',
        csvContacts: ['+15550001', '+15550002', '+15550003'].map((phone) => ({ phone })),
        excludeTagIds: ['tag-1'],
      },
      variables: {},
    })
    outcome.catch(() => {})
    await vi.runAllTimersAsync()
    return outcome
  }
  const contactInserts = () => h.writes.filter((w) => w.table === 'contacts')

  it('does not count CSV contacts that an excluded tag drops', async () => {
    await expect(sendCsvWithExclusion(2)).resolves.toMatchObject({ refusalMessage: null })
    expect(contactInserts()).toHaveLength(1)
  })

  it('still refuses a CSV audience that is over after the exclusion', async () => {
    await expect(sendCsvWithExclusion(1)).rejects.toThrow(refusal)
    expect(h.writes).toEqual([])
  })

  it('stops at a 402 on the first batch with everyone left pending', async () => {
    h.sendStatus = [402]

    const outcome = await run()

    expect(outcome.refusalMessage).toBe(refusal)
    expect(sendCalls()).toBe(1)
    expect(recipientUpdates()).toEqual([])
    const last = h.writes.filter((w) => w.table === 'broadcasts' && w.op === 'update').at(-1)
    expect(last?.values).toEqual({ delivery_lease_until: null })
  })

  it('sends when the audience fits exactly', async () => {
    h.usage = usageBody({ broadcast_recipients: { used: 470, limit: 500, period: 'month' } })

    const outcome = await run()

    expect(outcome.refusalMessage).toBeNull()
    expect(sendCalls()).toBe(3)
  })

  it('carries on when usage cannot be read, leaving the server to refuse', async () => {
    h.usage = null

    await run()

    expect(sendCalls()).toBe(3)
  })

  it('stops after a 402 batch, without a retry, and leaves the rest pending', async () => {
    h.sendStatus = [200, 402]

    const outcome = await run()

    expect(outcome.refusalMessage).toBe(refusal)
    expect(sendCalls()).toBe(2)
    // Only the ten that were sent are stamped; twenty stay pending.
    expect(recipientUpdates()).toHaveLength(10)
    expect(
      recipientUpdates().every((w) => (w.values as { status: string }).status === 'sent'),
    ).toBe(true)
    // The lease is given back so Resume is offered, and the campaign is not closed.
    const last = h.writes.filter((w) => w.table === 'broadcasts' && w.op === 'update').at(-1)
    expect(last?.values).toEqual({ delivery_lease_until: null })
  })
})

describe('the broadcast wizard after a batch with an unknown result', () => {
  const lastBroadcastUpdate = () =>
    h.writes.filter((w) => w.table === 'broadcasts' && w.op === 'update').at(-1)?.values

  const secondSend = (fail: () => Promise<Response>) => {
    const ok = globalThis.fetch
    let sends = 0
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/whatsapp/broadcast' && ++sends === 2) {
        h.requests.push(url)
        return fail()
      }
      return ok(url, init)
    })
  }

  it.each([
    ['the answer is lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server answers 500', async () => Response.json({ error: 'x' }, { status: 500 })],
    ['a gateway times out', async () => new Response('<html>504</html>', { status: 504 })],
  ])('sends no further batch when %s, and leaves the rest pending', async (_name, fail) => {
    secondSend(fail as () => Promise<Response>)

    const outcome = await run()

    expect(sendCalls()).toBe(2)
    // Ten sent, ten unknown; the last ten are not touched.
    expect(recipientUpdates().map((w) => w.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `r-c${i}`),
    )
    expect(outcome.refusalMessage).toBe(en.Broadcasts.sending.sendResultUnknown)
    // The lease is given back and the campaign stays open for Resume.
    expect(lastBroadcastUpdate()).toEqual({ delivery_lease_until: null })
  })

  it('closes the campaign when the unknown batch was the last one', async () => {
    h.contacts = h.contacts.slice(0, 20)
    secondSend(() => Promise.reject(new TypeError('Failed to fetch')))

    const outcome = await run()

    expect(outcome.refusalMessage).toBeNull()
    expect(lastBroadcastUpdate()).toEqual({ status: 'sent', delivery_lease_until: null })
  })

  it('goes on after a batch the server refused', async () => {
    h.sendStatus = [200, 400]

    await run()

    expect(sendCalls()).toBe(3)
  })

  it.each([en, es, pt, ko])('has the message in every language', (messages) => {
    expect(messages.Broadcasts.sending.sendResultUnknown).toBeTruthy()
  })
})

describe('the broadcast wizard and the chosen header media', () => {
  const url = 'https://cdn.example.com/offer.jpg'

  const saved = async (header_type: string | undefined, headerMediaUrl: string) => {
    const outcome = broadcastSending().createAndSendBroadcast({
      name: 'Launch',
      template: { name: 'hello', language: 'en_US', header_type } as never,
      audience: { type: 'all' },
      variables: {},
      headerMediaUrl,
    })
    await vi.runAllTimersAsync()
    await outcome
    const insert = h.writes.find((w) => w.table === 'broadcasts' && w.op === 'insert')
    return (insert!.values as { header_media_url?: string }).header_media_url
  }

  it.each(['image', 'video', 'document'])('saves the chosen %s, trimmed', async (type) => {
    expect(await saved(type, `  ${url}  `)).toBe(url)
  })

  it.each([
    ['a text header', 'text', url],
    ['no header', undefined, url],
    ['nothing chosen', 'image', '   '],
  ])('saves nothing for %s', async (_name, type, chosen) => {
    expect(await saved(type, chosen)).toBeUndefined()
  })
})

describe('the broadcast wizard and what it stores as a recipient error', () => {
  const stored = () =>
    new Set(recipientUpdates().map((w) => (w.values as { error_message: string }).error_message))

  const answer = (send: () => Promise<Response>) => {
    vi.stubGlobal('fetch', async (url: string) =>
      url === '/api/account/usage' ? new Response(JSON.stringify(usageBody())) : send(),
    )
  }

  beforeEach(() => {
    h.contacts = h.contacts.slice(0, 2)
  })

  it('keeps the server result for a send that timed out', async () => {
    answer(async () =>
      new Response(
        JSON.stringify({
          results: h.contacts.map((c) => ({
            phone: c.phone,
            status: 'failed',
            error: UNKNOWN_DELIVERY_ERROR,
          })),
        }),
      ),
    )

    await run()

    expect(stored()).toEqual(new Set([UNKNOWN_DELIVERY_ERROR]))
  })

  it.each([
    ['the connection drops', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway times out', async () => new Response('<html>504</html>', { status: 504 })],
    ['the server fails', async () => Response.json({ error: 'x' }, { status: 500 })],
  ])('records unknown delivery when %s', async (_name, send) => {
    answer(send as () => Promise<Response>)

    await run()

    expect(recipientUpdates()).toHaveLength(2)
    expect(stored()).toEqual(new Set([UNKNOWN_DELIVERY_ERROR]))
  })

  it("keeps the server's own message when it refused the batch", async () => {
    answer(async () => Response.json({ error: 'WhatsApp not configured.' }, { status: 400 }))

    await run()

    expect(stored()).toEqual(new Set(['WhatsApp not configured.']))
  })

  it('stores no raw error text', async () => {
    h.sendStatus = []
    answer(async () => Response.json({}, { status: 200 }))
    const results = { get results(): never { throw new Error('raw database text') } }
    answer(async () => ({ ok: true, status: 200, json: async () => results }) as never)

    await run()

    expect(stored()).toEqual(new Set([UNKNOWN_DELIVERY_ERROR]))
  })

  const sentAll = async () =>
    Response.json({ results: h.contacts.map((c) => ({ phone: c.phone, status: 'sent' })) })

  it('does not rewrite a row it has recorded when a later write throws', async () => {
    h.failUpdate = 2
    answer(sentAll)

    await run()

    const first = recipientUpdates().filter((w) => w.id === 'r-c0')
    expect(first.map((w) => (w.values as { status: string }).status)).toEqual(['sent'])
    expect(recipientUpdates().at(-1)).toMatchObject({
      id: 'r-c1',
      values: { status: 'failed', error_message: UNKNOWN_DELIVERY_ERROR },
    })
  })

  it('records unknown delivery for a recipient the answer says nothing about', async () => {
    answer(async () => Response.json({ results: [] }))

    await run()

    expect(stored()).toEqual(new Set([UNKNOWN_DELIVERY_ERROR]))
  })

  it('says a contact has no phone only when it has none', async () => {
    h.contacts = [h.contacts[0], { id: 'c1', phone: '' }]
    answer(async () =>
      Response.json({ results: [{ phone: h.contacts[0].phone, status: 'sent' }] }),
    )

    await run()

    expect(recipientUpdates().at(-1)).toMatchObject({
      id: 'r-c1',
      values: { error_message: 'No phone number on contact' },
    })
  })
})

describe('the broadcast wizard and what it tells the user', () => {
  it('names no database text when the broadcast cannot be created', async () => {
    h.broadcastError = { message: 'Failing row contains (secret value)' }

    const error = await run().catch((e: Error) => e)

    expect((error as Error).message).toContain('Failed to create broadcast')
    expect((error as Error).message).not.toContain('secret value')
  })

  it.each([
    ['en', en],
    ['es', es],
    ['pt', pt],
    ['ko', ko],
  ])('has no place for raw error text in %s', (_, messages) => {
    const sending = messages.Broadcasts.sending
    for (const key of [
      'lookupCsvContactsFailed',
      'createCsvContactsFailed',
      'createBroadcastFailed',
      'insertRecipientBatchFailed',
    ] as const) {
      expect(sending[key]).not.toContain('{error}')
    }
  })
})

describe('the broadcast wizard when the delivery lease fails', () => {
  it('logs no raw database message', async () => {
    h.lease = { status: 'error', message: 'Failing row contains (secret value)' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await run()

    expect(log).toHaveBeenCalled()
    expect(log.mock.calls.flat().join(' ')).not.toContain('secret value')
    log.mockRestore()
  })
})

describe('the broadcast wizard and the send gate', () => {
  const reason = 'Your organization is suspended.'

  it('leaves recipients that were not sent pending, stops and says why', async () => {
    for (let i = 5; i < 10; i++) h.answers[`+1555${i}`] = { status: 'not_sent', error: reason }

    const outcome = await run()

    expect(outcome.refusalMessage).toBe(reason)
    expect(sendCalls()).toBe(1)
    expect(recipientUpdates().map((w) => w.id)).toEqual(
      Array.from({ length: 5 }, (_, i) => `r-c${i}`),
    )
    const last = h.writes.filter((w) => w.table === 'broadcasts' && w.op === 'update').at(-1)
    expect(last?.values).toEqual({ delivery_lease_until: null })
  })

  it('stores the opt-out code of a refused recipient', async () => {
    h.contacts = h.contacts.slice(0, 2)
    h.answers['+15550'] = { status: 'failed', error: 'contact_opted_out' }

    await run()

    expect(recipientUpdates()[0].values).toMatchObject({
      status: 'failed',
      error_message: 'contact_opted_out',
    })
  })

  it('does not count a CSV contact that has opted out', async () => {
    h.existing = [
      { id: 'a', phone: '+15550001', opted_out_at: '2027-01-01' },
      { id: 'b', phone: '+15550002' },
    ]
    h.excluded = new Set(['a'])
    h.usage = usageBody({ broadcast_recipients: { used: 499, limit: 500, period: 'month' } })

    const outcome = broadcastSending().createAndSendBroadcast({
      name: 'Launch',
      template: { name: 'hello', language: 'en_US' } as never,
      audience: { type: 'csv', csvContacts: [{ phone: '+15550001' }, { phone: '+15550002' }] },
      variables: {},
    })
    outcome.catch(() => {})
    await vi.runAllTimersAsync()

    await expect(outcome).resolves.toMatchObject({ refusalMessage: null })
  })
})

describe('the broadcast wizard when the account stops between batches', () => {
  const lastBroadcastUpdate = () =>
    h.writes.filter((w) => w.table === 'broadcasts' && w.op === 'update').at(-1)?.values

  it.each(['account_suspended', 'account_cancelled', 'account_pending'])(
    'stops at a 403 %s and leaves the rest pending',
    async (code) => {
      const ok = globalThis.fetch
      let sends = 0
      vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
        if (url === '/api/whatsapp/broadcast' && ++sends === 2) {
          h.requests.push(url)
          return Response.json({ error: 'Stopped.', code }, { status: 403 })
        }
        return ok(url, init)
      })

      const outcome = await run()

      expect(outcome.refusalMessage).toBe('Stopped.')
      expect(sendCalls()).toBe(2)
      expect(recipientUpdates()).toHaveLength(10)
      expect(lastBroadcastUpdate()).toEqual({ delivery_lease_until: null })
    },
  )

  it('records a 403 for another reason as before', async () => {
    const ok = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) =>
      url === '/api/whatsapp/broadcast'
        ? Response.json({ error: 'Your role cannot do this.' }, { status: 403 })
        : ok(url, init),
    )
    h.contacts = h.contacts.slice(0, 2)

    const outcome = await run()

    expect(outcome.refusalMessage).toBeNull()
    expect(recipientUpdates()).toHaveLength(2)
  })

  it.each([
    ['suspended', en.LibErrors.auth.accountSuspended],
    ['cancelled', en.LibErrors.auth.accountCancelled],
  ])('gives the account as the reason of a lost lease when it is %s', async (status, reason) => {
    h.renewal = { status: 'lost' }
    h.accountStatus = status

    const outcome = await run()

    expect(outcome).toMatchObject({ interruption: null, refusalMessage: reason })
    expect(sendCalls()).toBe(1)
    expect(recipientUpdates()).toHaveLength(10)
    expect(lastBroadcastUpdate()).toEqual({ delivery_lease_until: null })
  })

  it.each([
    ['writable', 'active'],
    ['unreadable', null],
  ])('still reports another delivery when the account is %s', async (_name, status) => {
    h.renewal = { status: 'lost' }
    h.accountStatus = status

    const outcome = await run()

    expect(outcome).toMatchObject({ interruption: 'lease_lost', refusalMessage: null })
  })
})
