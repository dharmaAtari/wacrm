import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sendChange, sendPlatformChange } from './admin-change'

const fetchMock = vi.fn()
let location: { href: string }

beforeEach(() => {
  location = { href: '/admin/organizations' }
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('window', { location })
})
afterEach(() => vi.unstubAllGlobals())

const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }))

describe('sendChange', () => {
  it('sends the method and the body as JSON', async () => {
    answer(200, { status: 'suspended' })
    const body = { to: 'suspended', reason: 'policy' }

    await expect(sendChange('suspend', '/x/status', 'POST', body)).resolves.toEqual({
      kind: 'done',
    })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/x/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(location.href).toBe('/admin/organizations')
  })

  it('reports an unreachable server', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))

    await expect(sendChange('edit', '/x', 'PATCH', {})).resolves.toEqual({
      kind: 'error',
      key: 'network',
      fields: [],
    })
  })

  it('sends an out of date code to two-factor', async () => {
    answer(401, { code: 'mfa_required' })

    await expect(sendChange('resend', '/x', 'POST', {})).resolves.toEqual({ kind: 'mfa' })
    expect(location.href).toBe('/admin/mfa')
  })
})

describe('sendPlatformChange', () => {
  it('patches with the changes and sends the browser to two-factor on mfa_required', async () => {
    answer(401, { code: 'mfa_required' })

    await expect(sendPlatformChange('/api/admin/settings', { sac_code: null })).resolves.toEqual({
      kind: 'mfa',
    })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"sac_code":null}',
    })
    expect(location.href).toBe('/admin/mfa')
  })

  it('says the server was not reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    await expect(sendPlatformChange('/x', {})).resolves.toEqual({
      kind: 'error',
      key: 'network',
      fields: [],
    })
  })
})
