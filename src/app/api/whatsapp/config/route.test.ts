import { beforeEach, describe, expect, it, vi } from 'vitest'

// The service-role client refuses to start without these. Dummy values:
// `@supabase/supabase-js` is mocked below.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key'

let callerRole = 'admin'
let signedIn = true
let accountStatus = 'active'

const configInserts: Record<string, unknown>[] = []
const configUpdates: Record<string, unknown>[] = []
const serviceRoleConfigScopes: [string, unknown][] = []
let userClientConfigWrites = 0
let configDeletes = 0
const templateResets: { patch: unknown; filters: [string, unknown][] }[] = []
let templateResetError: { code: string } | null = null
/** Template resets and config writes, in the order they happened. */
const writeOrder: string[] = []

const STORED_CONFIG = {
  id: 'cfg-1',
  phone_number_id: '111222333',
  waba_id: '444555666',
  access_token: 'enc-token',
  status: 'connected',
  registered_at: null,
  verify_token: null,
}

let storedConfig: Omit<typeof STORED_CONFIG, 'registered_at' | 'verify_token'> & {
  registered_at: string | null
  verify_token: string | null
} | null = null

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme', status: accountStatus }, error: null }
        case 'whatsapp_config':
          return { data: storedConfig, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(chain)
    b.insert = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.update = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'whatsapp_config') {
        configDeletes += 1
        writeOrder.push('config')
      }
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () =>
        signedIn
          ? { data: { user: { id: 'user-1' } }, error: null }
          : { data: { user: null }, error: { message: 'no session' } },
      ),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

const serviceRole = vi.hoisted(() => ({ lookups: 0 }))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      serviceRole.lookups += 1
      const b: Record<string, unknown> = {}
      let sawNeq = false
      let reset: (typeof templateResets)[number] | null = null
      b.select = vi.fn(() => b)
      b.neq = vi.fn(() => {
        sawNeq = true
        return b
      })
      b.eq = vi.fn((column: string, value: unknown) => {
        if (table === 'whatsapp_config') serviceRoleConfigScopes.push([column, value])
        reset?.filters.push([column, value])
        return b
      })
      b.insert = vi.fn((row: Record<string, unknown>) => {
        if (table === 'whatsapp_config') {
          configInserts.push(row)
          writeOrder.push('config')
        }
        return b
      })
      b.update = vi.fn((patch: Record<string, unknown>) => {
        if (table === 'whatsapp_config') {
          configUpdates.push(patch)
          writeOrder.push('config')
        }
        if (table === 'message_templates') {
          reset = { patch, filters: [] }
          templateResets.push(reset)
          writeOrder.push('templates')
        }
        return b
      })
      const read = () =>
        table === 'whatsapp_config' && !sawNeq
          ? { data: storedConfig, error: null }
          : { data: null, error: null }
      b.single = vi.fn(async () => read())
      b.maybeSingle = vi.fn(async () => read())
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: reset ? templateResetError : null })
      return b
    }),
  })),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
}))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333', display_phone_number: '+1 555 0100' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

const { MetaApiError } =
  await vi.importActual<typeof import('@/lib/whatsapp/meta-api')>(
    '@/lib/whatsapp/meta-api',
  )

import { DELETE, GET, POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function saveConfig(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '111222333',
        waba_id: '444555666',
        access_token: 'caller-supplied-token',
        pin: '123456',
        ...overrides,
      }),
    }),
  )
}

function metaCallCount() {
  return (
    meta.verifyPhoneNumber.mock.calls.length +
    meta.listWabaPhoneNumbers.mock.calls.length +
    meta.registerPhoneNumber.mock.calls.length +
    meta.subscribeWabaToApp.mock.calls.length +
    meta.getSubscribedApps.mock.calls.length
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  callerRole = 'admin'
  signedIn = true
  accountStatus = 'active'
  storedConfig = null
  configInserts.length = 0
  configUpdates.length = 0
  configDeletes = 0
  templateResets.length = 0
  templateResetError = null
  writeOrder.length = 0
  serviceRoleConfigScopes.length = 0
  userClientConfigWrites = 0
  serviceRole.lookups = 0
  supabaseMock = makeSupabaseMock()
  for (const fn of Object.values(meta)) fn.mockClear()
})

describe('POST /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role before any Meta call', async (role) => {
    callerRole = role

    const res = await saveConfig()

    expect(res.status).toBe(403)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
    expect(configInserts).toHaveLength(0)
    expect(configUpdates).toHaveLength(0)
  })

  it('answers 401 without a session and calls nothing', async () => {
    signedIn = false

    const res = await saveConfig()

    expect(res.status).toBe(401)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
  })

  it.each(['admin', 'owner'])('lets the %s role verify, register, subscribe and save', async (role) => {
    callerRole = role

    const res = await saveConfig()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, saved: true, registered: true })
    expect(meta.verifyPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.listWabaPhoneNumbers).toHaveBeenCalledTimes(1)
    expect(meta.registerPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.subscribeWabaToApp).toHaveBeenCalledTimes(1)
    expect(configInserts).toHaveLength(1)
    expect(configInserts[0]).toMatchObject({ account_id: 'acct-1', user_id: 'user-1' })
  })
})

describe('POST /api/whatsapp/config write path', () => {
  it('inserts a new config through the service role, never the caller session', async () => {
    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configInserts).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
  })

  it('updates an existing config through the service role, scoped to the caller account', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: null }

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configUpdates).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
    expect(serviceRoleConfigScopes).toContainEqual(['account_id', 'acct-1'])
  })
})

describe('POST /api/whatsapp/config registration state', () => {
  const REGISTERED_AT = '2026-01-01T00:00:00.000Z'

  it('clears registered_at when the phone number changes and no PIN is given', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }
    meta.verifyPhoneNumber.mockResolvedValueOnce({
      id: '999888777',
      display_phone_number: '+1 555 0199',
    })
    meta.listWabaPhoneNumbers.mockResolvedValueOnce([{ id: '999888777' }])

    const res = await saveConfig({ phone_number_id: '999888777', pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({
      success: true,
      saved: true,
      registered: false,
      registration_skipped: true,
    })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      phone_number_id: '999888777',
      registered_at: null,
    })
  })

  it('keeps registered_at when the same registered number is saved without a PIN', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }

    const res = await saveConfig({ pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, registered: true, registration_skipped: false })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates[0]).toMatchObject({ registered_at: REGISTERED_AT })
  })
})

describe('POST /api/whatsapp/config access token', () => {
  it.each(['tok\nen', 'tok\0en'])(
    'refuses %j before any Meta call',
    async (token) => {
      const res = await saveConfig({ access_token: token })

      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain('tok\\')
      expect(metaCallCount()).toBe(0)
      expect(configInserts).toHaveLength(0)
    }
  )

  it('keeps an error that quotes the token out of the answer and the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    meta.verifyPhoneNumber.mockRejectedValueOnce(
      new TypeError('"Bearer caller-supplied-token" is an invalid header value.'),
    )

    const res = await saveConfig()
    const answer = await res.text()

    const logged = JSON.stringify(log.mock.calls)
    log.mockRestore()
    expect(res.status).toBe(502)
    expect(answer).not.toContain('caller-supplied-token')
    expect(logged).not.toContain('caller-supplied-token')
  })
})

describe('POST /api/whatsapp/config token characters', () => {
  it.each(['tok en', 'tok"en', "tok'en"])(
    'refuses %s before any Meta call',
    async (token) => {
      const res = await saveConfig({ access_token: token })

      expect(res.status).toBe(400)
      expect(metaCallCount()).toBe(0)
    }
  )

  it("logs only Meta's codes, and answers without the token it quotes", async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    meta.verifyPhoneNumber.mockRejectedValueOnce(
      new MetaApiError('Bad token EAAGm0PX4ZCpsBAKZCabc123, trace words', {
        httpStatus: 401,
        code: 190,
        fbtraceId: 'trace-1',
      }),
    )

    const res = await saveConfig()
    const answer = await res.text()

    const logged = JSON.stringify(log.mock.calls)
    log.mockRestore()
    expect(answer).not.toContain('EAAGm0')
    expect(logged).not.toContain('EAAGm0')
    expect(logged).not.toContain('trace words')
    expect(logged).toContain('trace-1')
  })
})

describe('DELETE /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and deletes nothing', async (role) => {
    callerRole = role
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(403)
    expect(configDeletes).toBe(0)
  })

  it('lets an admin reset the configuration', async () => {
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(configDeletes).toBe(1)
  })
})

describe('GET /api/whatsapp/config', () => {
  it('stays readable for a viewer and never returns the token', async () => {
    callerRole = 'viewer'
    storedConfig = STORED_CONFIG

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.connected).toBe(true)
    expect(JSON.stringify(body)).not.toContain('plaintext-token')
    expect(JSON.stringify(body)).not.toContain('enc-token')
  })

  it.each([
    ['enc-verify', true],
    [null, false],
  ])('says whether a verify token is saved without returning it (%s)', async (saved, expected) => {
    storedConfig = { ...STORED_CONFIG, verify_token: saved }

    const body = await (await GET()).json()

    expect(body.has_verify_token).toBe(expected)
    expect(JSON.stringify(body)).not.toContain('enc-verify')
  })
})

describe('GET /api/whatsapp/config for an account that may not write', () => {
  it.each(['suspended', 'pending', 'created'])(
    'answers from the stored row without calling Meta (%s)',
    async (status) => {
      accountStatus = status
      storedConfig = { ...STORED_CONFIG, verify_token: 'enc-verify' }

      const res = await GET()

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        connected: true,
        live_check: false,
        waba_subscription: { checked: false, subscribed: null, app_id_match: null },
        has_verify_token: true,
      })
      expect(metaCallCount()).toBe(0)
    },
  )

  it('says not connected when the stored row says so', async () => {
    accountStatus = 'suspended'
    storedConfig = { ...STORED_CONFIG, status: 'disconnected' }

    const body = await (await GET()).json()

    expect(body.connected).toBe(false)
    expect(metaCallCount()).toBe(0)
  })

  it.each(['trial', 'past_due'])('still checks with Meta while writable (%s)', async (status) => {
    accountStatus = status
    storedConfig = STORED_CONFIG

    await GET()

    expect(meta.verifyPhoneNumber).toHaveBeenCalledTimes(1)
  })
})

describe('GET /api/whatsapp/config rate limit', () => {
  it('refuses a caller over the limit without reading the config or calling Meta', async () => {
    storedConfig = STORED_CONFIG
    for (let i = 0; i < 30; i++) expect((await GET()).status).toBe(200)
    serviceRole.lookups = 0
    for (const fn of Object.values(meta)) fn.mockClear()

    const res = await GET()

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBeTruthy()
    expect(serviceRole.lookups).toBe(0)
    expect(metaCallCount()).toBe(0)
  })
})

// A template's category holds for the WhatsApp Business Account that gave it,
// and decides what a send costs.
describe('template categories when the WhatsApp Business Account changes', () => {
  const RESET = { patch: { category: 'Marketing' }, filters: [['account_id', 'acct-1']] }

  it.each([
    ['changes', STORED_CONFIG, { waba_id: '777888999' }],
    ['is cleared', STORED_CONFIG, { waba_id: '' }],
    ['is set for the first time', { ...STORED_CONFIG, waba_id: null }, {}],
    // A disconnect deletes the row, so nothing says which account it was.
    ['is saved again after a disconnect', null, {}],
  ])('resets them before saving when the id %s', async (_name, stored, body) => {
    storedConfig = stored as typeof storedConfig

    const res = await saveConfig(body)

    expect(res.status).toBe(200)
    expect(templateResets).toEqual([RESET])
    expect(writeOrder).toEqual(['templates', 'config'])
  })

  it('keeps them when the id stays the same', async () => {
    storedConfig = { ...STORED_CONFIG }

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(templateResets).toEqual([])
    expect(configUpdates).toHaveLength(1)
  })

  it.each([
    ['a change', STORED_CONFIG],
    ['a first save', null],
  ])('refuses %s when the reset fails', async (_name, stored) => {
    storedConfig = stored
    templateResetError = { code: '57014' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await saveConfig({ waba_id: '777888999' })

    log.mockRestore()
    expect(res.status).toBe(500)
    expect(configInserts).toHaveLength(0)
    expect(configUpdates).toHaveLength(0)
  })

  it('resets them before a disconnect', async () => {
    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(templateResets).toEqual([RESET])
    expect(writeOrder).toEqual(['templates', 'config'])
  })

  it('refuses a disconnect when the reset fails', async () => {
    templateResetError = { code: '57014' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await DELETE()

    log.mockRestore()
    expect(res.status).toBe(500)
    expect(configDeletes).toBe(0)
  })

  it('leaves them alone for a caller who may not save', async () => {
    callerRole = 'agent'

    await saveConfig({ waba_id: '777888999' })
    await DELETE()

    expect(templateResets).toEqual([])
  })
})
