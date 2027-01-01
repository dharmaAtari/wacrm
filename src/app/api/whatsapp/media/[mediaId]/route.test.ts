import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  accountId: 'acc-1' as string | null,
  downloadContentType: 'image/jpeg',
  metaMimeType: 'image/jpeg',
  rateLimitOk: true,
  contentLength: 3 as number | null,
  openError: null as Error | null,
  messages: [] as Record<string, string>[],
  lookupError: null as { code: string } | null,
  metaCalls: 0,
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  },
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: h.user }, error: null }),
    },
    from(table: string) {
      if (table === 'messages') {
        const filters: [string, string][] = []
        const query = {
          select: () => query,
          eq: (column: string, value: string) => {
            filters.push([column, value])
            return query
          },
          limit: () => query,
          maybeSingle: async () => ({
            data: h.lookupError
              ? null
              : (h.messages.find((row) =>
                  filters.every(([column, value]) => row[column] === value)
                ) ?? null),
            error: h.lookupError,
          }),
        }
        return query
      }
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({
          data:
            table === 'profiles' && h.accountId
              ? { account_id: h.accountId, account_role: 'agent' }
              : table === 'accounts'
                ? { id: h.accountId, name: 'Acme', status: 'active' }
                : null,
        }),
        single: async () => ({
          data: table === 'whatsapp_config' ? { access_token: 'enc-token' } : null,
          error: null,
        }),
      }
      return chain
    },
  }),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { access_token: 'enc-token' }, error: null }),
          maybeSingle: async () => ({ data: { access_token: 'enc-token' }, error: null }),
        }),
      }),
    }),
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => `plain-${value}`,
}))

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappMedia: { limit: 240, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: h.rateLimitOk }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: async () => {
    h.metaCalls++
    return {
      url: 'https://lookaside.example/media',
      mimeType: h.metaMimeType,
      fileSize: 3,
    }
  },
  openMediaStream: async () => {
    if (h.openError) throw h.openError
    return {
      stream: new Response('abc').body,
      contentType: h.downloadContentType,
      contentLength: h.contentLength,
    }
  },
}))

import { GET } from './route'

function call(mediaId = '1234567890') {
  return GET(new Request(`http://localhost/api/whatsapp/media/${mediaId}`), {
    params: Promise.resolve({ mediaId }),
  })
}

function message(mediaId: string, accountId = 'acc-1', sender = 'customer') {
  return {
    media_url: `/api/whatsapp/media/${mediaId}`,
    sender_type: sender,
    'conversations.account_id': accountId,
  }
}

beforeEach(() => {
  h.messages = [message('1234567890'), message('42')]
  h.lookupError = null
  h.metaCalls = 0
  h.user = { id: 'user-1' }
  h.accountId = 'acc-1'
  h.downloadContentType = 'image/jpeg'
  h.metaMimeType = 'image/jpeg'
  h.rateLimitOk = true
  h.contentLength = 3
  h.openError = null
})

describe('GET /api/whatsapp/media/[mediaId]', () => {
  it('serves an image inline with the hardening headers', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('content-disposition')).toBe('inline')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(await res.text()).toBe('abc')
  })

  it.each(['me', '123%2F..%2Fme', 'abc'])('rejects the non-numeric media id %s', async (id) => {
    const res = await call(id)
    expect(res.status).toBe(400)
  })

  it('forces a customer-sent HTML document to download', async () => {
    h.downloadContentType = 'text/html; charset=utf-8'
    h.metaMimeType = 'text/html'
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
  })

  it('forces an SVG image to download', async () => {
    h.downloadContentType = 'image/svg+xml'
    const res = await call()
    expect(res.headers.get('content-disposition')).toBe('attachment')
  })

  it('names a PDF download after the media id', async () => {
    h.downloadContentType = 'application/pdf'
    const res = await call('42')
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="42.pdf"')
  })

  it('never lets a shared cache store the response', async () => {
    const res = await call()
    const cacheControl = res.headers.get('cache-control') ?? ''
    expect(cacheControl).toBe('private, max-age=86400')
    expect(cacheControl).not.toContain('public')
  })

  it('rejects an unauthenticated caller before touching Meta', async () => {
    h.user = null
    const res = await call()
    expect(res.status).toBe(401)
  })

  it('rejects a caller with no linked account', async () => {
    h.accountId = null
    const res = await call()
    expect(res.status).toBe(403)
  })

  it('streams the body and forwards the declared length', async () => {
    const res = await call()
    expect(res.body).toBeInstanceOf(ReadableStream)
    expect(res.headers.get('content-length')).toBe('3')
    expect(await res.text()).toBe('abc')
  })

  it('omits Content-Length when Meta did not declare one', async () => {
    h.contentLength = null
    const res = await call()
    expect(res.headers.get('content-length')).toBeNull()
    expect(await res.text()).toBe('abc')
  })

  it('returns a generic 500 without the upstream error text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.openError = new Error('Media exceeds 104857600 bytes')
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('104857600')
  })

  it.each([
    ["another account's media id", [message('555', 'acc-2')]],
    ['an unknown media id', []],
    // A signed-in agent can insert rows of their own with any media_url
    // (migration 066), so only what a customer sent proves ownership.
    ["an id only on an agent's message", [message('555', 'acc-1', 'agent')]],
  ])('answers 404 without calling Meta for %s', async (_, messages) => {
    h.messages = messages
    const res = await call('555')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Media not found' })
    expect(h.metaCalls).toBe(0)
  })

  it('answers 500 without calling Meta when the lookup fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.lookupError = { code: 'XX000' }
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to fetch media' })
    expect(h.metaCalls).toBe(0)
    log.mockRestore()
  })
})
