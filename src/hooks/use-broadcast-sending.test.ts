import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usageBody } from '@/lib/account-state/usage.test-helper'
import { UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'

// There is no DOM here: React's state and the auth context are stubbed so the
// hook can be called as a plain function.
const h = vi.hoisted(() => ({
  contacts: [] as { id: string; phone: string }[],
  writes: [] as { table: string; op: string; values: unknown }[],
  requests: [] as string[],
  usage: null as unknown,
  sendStatus: [] as number[],
  existing: [] as { id: string; phone: string }[],
  excluded: new Set<string>(),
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
  acquireWizardDeliveryLease: async () => ({ status: 'held', lease: 'lease-1' }),
  renewWizardDeliveryLease: async () => ({ status: 'held', lease: 'lease-1' }),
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
      for (const name of ['select', 'eq', 'is', 'in', 'order']) chain[name] = () => chain
      for (const op of ['insert', 'update']) {
        chain[op] = (values: unknown) => {
          h.writes.push({ table, op, values })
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
      chain.single = async () => ({ data: { id: 'b-1' }, error: null })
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
  h.usage = usageBody()
  h.sendStatus = []
  h.existing = []
  h.excluded = new Set()
  vi.useFakeTimers()
  let sends = 0
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    h.requests.push(url)
    if (url === '/api/account/usage') {
      return h.usage
        ? new Response(JSON.stringify(h.usage))
        : new Response('{}', { status: 500 })
    }
    const status = h.sendStatus[sends++] ?? 200
    const recipients = JSON.parse(init!.body!).recipients as { phone: string }[]
    return new Response(
      JSON.stringify(
        status === 200
          ? { results: recipients.map((r) => ({ phone: r.phone, status: 'sent' })) }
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

    expect(stored()).toEqual(new Set(['Unknown error']))
  })
})
