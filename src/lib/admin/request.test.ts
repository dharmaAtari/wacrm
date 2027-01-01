import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ForbiddenError } from '@/lib/auth/account'

import { assertSameOriginJson, requestMeta } from './request'

const SITE = 'https://app.example.com'

const post = (headers: Record<string, string>) =>
  new Request(`${SITE}/api/admin/organizations`, { method: 'POST', headers })

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', `${SITE}/`)
  vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
})
afterEach(() => vi.unstubAllEnvs())

describe('requestMeta', () => {
  it('takes an IP address and the user agent', () => {
    const request = post({ 'x-forwarded-for': '10.0.0.1, 203.0.113.7', 'user-agent': 'Browser' })

    expect(requestMeta(request)).toEqual({ ip: '203.0.113.7', userAgent: 'Browser' })
    expect(requestMeta(post({ 'x-real-ip': '2001:db8::1' })).ip).toBe('2001:db8::1')
  })

  it('has no IP for anything that does not parse as one', () => {
    for (const value of ['unknown', 'example.com', '203.0.113.7:80', 'fe80::1%eth0', '1.2.3']) {
      expect(requestMeta(post({ 'x-real-ip': value })).ip, value).toBeNull()
    }
    expect(requestMeta(post({}))).toEqual({ ip: null, userAgent: null })
  })

  it('cuts the user agent to 300 characters', () => {
    const meta = requestMeta(post({ 'user-agent': 'a'.repeat(400) }))

    expect(meta.userAgent).toBe('a'.repeat(300))
  })
})

describe('assertSameOriginJson', () => {
  const ok = { origin: SITE, 'content-type': 'application/json' }

  it('passes JSON from the site itself', () => {
    expect(() => assertSameOriginJson(post(ok))).not.toThrow()
    expect(() =>
      assertSameOriginJson(post({ ...ok, 'content-type': 'Application/JSON; charset=utf-8' })),
    ).not.toThrow()
  })

  it('refuses another origin, no origin, and other content types', () => {
    const refused: Record<string, string>[] = [
      { ...ok, origin: 'https://evil.example.com' },
      { ...ok, origin: 'http://app.example.com' },
      { ...ok, origin: `${SITE}.evil.test` },
      { ...ok, origin: 'null' },
      { 'content-type': 'application/json' },
      { origin: SITE },
      { ...ok, 'content-type': 'text/plain' },
      { ...ok, 'content-type': 'application/jsonp' },
      { ...ok, 'content-type': 'text/plain; x=application/json' },
    ]
    for (const headers of refused) {
      expect(() => assertSameOriginJson(post(headers)), JSON.stringify(headers)).toThrow(
        ForbiddenError,
      )
    }
  })

  it('refuses everything when the site origin is not set or unreadable', () => {
    for (const value of ['', 'app.example.com']) {
      vi.stubEnv('NEXT_PUBLIC_SITE_URL', value)
      expect(() => assertSameOriginJson(post(ok)), value).toThrow(ForbiddenError)
    }
  })
})
