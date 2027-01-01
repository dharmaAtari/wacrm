import { beforeEach, describe, expect, it, vi } from 'vitest'

import { generateApiKey } from '@/lib/api-keys/keys'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

// A business that may not write must still be able to stop its webhooks: read
// them, switch one off and delete one, and nothing else. The real
// `requireApiKey` runs; the key lookup and the database are stand-ins.

const h = vi.hoisted(() => ({
  status: 'active',
  writes: [] as { op: string; values?: unknown }[],
}))

vi.mock('@/lib/api-keys/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-keys/store')>()),
  findActiveKeyByHash: async () => ({
    id: 'key-1',
    account_id: 'acct-1',
    created_by: 'user-1',
    scopes: ['webhooks:manage'],
    account_status: h.status,
  }),
  touchLastUsed: () => {},
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: async () => ({ data: true, error: null }),
    from: () => {
      const row = { id: ID, url: 'https://example.com/hook', events: [] }
      const b: Record<string, unknown> = {}
      for (const name of ['select', 'eq']) b[name] = () => b
      for (const op of ['insert', 'update', 'delete']) {
        b[op] = (values?: unknown) => {
          h.writes.push({ op, values })
          return b
        }
      }
      b.order = async () => ({ data: [row], error: null })
      b.maybeSingle = async () => ({ data: row, error: null })
      b.single = async () => ({ data: row, error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: () => 'enc' }))

import { GET as list, POST } from './route'
import { DELETE, GET as read, PATCH } from './[id]/route'

const ID = '11111111-1111-4111-8111-111111111111'
const KEY = generateApiKey().plaintext
const context = { params: Promise.resolve({ id: ID }) }

function request(method: string, body?: unknown) {
  return new Request(`https://crm.example.com/api/v1/webhooks/${ID}`, {
    method,
    headers: { authorization: `Bearer ${KEY}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const create = () =>
  POST(request('POST', { url: 'https://example.com/hook', events: ['message.received'] }))

beforeEach(() => {
  __resetRateLimitForTests()
  h.writes = []
})

describe.each(['suspended', 'pending', 'created'])('webhooks of a %s account', (status) => {
  beforeEach(() => {
    h.status = status
  })

  it('can be listed and read', async () => {
    expect((await list(request('GET'))).status).toBe(200)
    expect((await read(request('GET'), context)).status).toBe(200)
  })

  it('can be switched off', async () => {
    const res = await PATCH(request('PATCH', { is_active: false }), context)
    expect(res.status).toBe(200)
    expect(h.writes).toEqual([{ op: 'update', values: { is_active: false } }])
  })

  it('can be deleted', async () => {
    expect((await DELETE(request('DELETE'), context)).status).toBe(200)
    expect(h.writes.map((w) => w.op)).toEqual(['delete'])
  })

  it.each([
    ['switched on', { is_active: true }],
    ['switched off along with a new address', { is_active: false, url: 'https://example.org/x' }],
    ['switched off along with new events', { is_active: false, events: ['message.received'] }],
    ['switched off along with an unknown field', { is_active: false, note: 'x' }],
    ['given a new address', { url: 'https://example.org/x' }],
    ['given a string for false', { is_active: 'false' }],
    ['sent an empty change', {}],
    ['sent no object', null],
  ])('cannot be %s', async (_name, body) => {
    const res = await PATCH(request('PATCH', body), context)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toMatch(/^account_(suspended|pending)$/)
    expect(h.writes).toEqual([])
  })

  it('cannot be added', async () => {
    expect((await create()).status).toBe(403)
    expect(h.writes).toEqual([])
  })
})

describe.each(['cancelled', 'bogus'])('webhooks of a %s account', (status) => {
  it('are refused altogether', async () => {
    h.status = status
    for (const res of [
      await list(request('GET')),
      await read(request('GET'), context),
      await PATCH(request('PATCH', { is_active: false }), context),
      await DELETE(request('DELETE'), context),
      await create(),
    ]) {
      expect(res.status).toBe(403)
    }
    expect(h.writes).toEqual([])
  })
})

describe('webhooks of an active account', () => {
  it('can be changed and added', async () => {
    h.status = 'active'
    const changed = await PATCH(request('PATCH', { is_active: true }), context)
    expect(changed.status).toBe(200)
    expect((await create()).status).toBe(201)
  })
})
