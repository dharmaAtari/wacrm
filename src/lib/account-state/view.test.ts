import { describe, expect, it, vi } from 'vitest'

import {
  bannerFor,
  buildAccountStateResponse,
  dashboardRedirect,
  fetchAccountState,
  shouldStartTrial,
  startTrial,
  statusScreen,
  type AccountStateLoad,
  type AccountStateResponse,
} from './view'

const plan = {
  id: 'trial',
  name: 'Trial',
  max_users: 8,
  max_contacts: 10000,
  max_broadcast_recipients: 100,
  max_active_automations: 25,
  storage_mb: 1024,
  api_access: false,
}

const account = {
  status: 'suspended',
  trial_ends_at: '2027-01-10T00:00:00+00:00',
  grace_ends_at: null,
  current_period_end: null,
  suspended_reason: 'non_payment',
  limit_overrides: {},
}

const state = (status: string) =>
  buildAccountStateResponse({ ...account, status }, plan)

const ok = (status: string): AccountStateLoad => ({ kind: 'ok', state: state(status) })

const STATUSES = [
  'created',
  'pending',
  'trial',
  'active',
  'past_due',
  'suspended',
  'cancelled',
]

describe('buildAccountStateResponse', () => {
  it('uses the names of architecture section 8.2, without usage', () => {
    expect(buildAccountStateResponse(account, plan)).toEqual({
      status: 'suspended',
      plan: { id: 'trial', name: 'Trial' },
      writable: false,
      trial_ends_at: '2027-01-10T00:00:00+00:00',
      grace_ends_at: null,
      current_period_end: null,
      suspended_reason: 'non_payment',
      limits: {
        max_users: 8,
        max_contacts: 10000,
        max_broadcast_recipients: 100,
        max_active_automations: 25,
        storage_mb: 1024,
        api_access: false,
      },
    })
  })

  it('lets an override replace a plan limit, and ignores a wrong type', () => {
    const limit_overrides = {
      max_users: 12,
      api_access: true,
      storage_mb: 'lots',
      secret: 'x',
    }

    expect(buildAccountStateResponse({ ...account, limit_overrides }, plan).limits).toEqual({
      max_users: 12,
      max_contacts: 10000,
      max_broadcast_recipients: 100,
      max_active_automations: 25,
      storage_mb: 1024,
      api_access: true,
    })
  })
})

describe('fetchAccountState', () => {
  const answering = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }))

  it.each(STATUSES)('returns %s as loaded, without using a cached answer', async (status) => {
    const request = answering(200, state(status))

    expect(await fetchAccountState(request)).toEqual({ kind: 'ok', state: state(status) })
    expect(request).toHaveBeenCalledWith(
      '/api/account/state',
      expect.objectContaining({ cache: 'no-store' }),
    )
  })

  it.each([
    ['a signed-out answer', answering(401, { error: 'no' })],
    ['a server error', answering(500, { error: 'no' })],
    ['a body with no status', answering(200, {})],
    ['an unknown status', answering(200, { ...state('active'), status: 'frozen' })],
    ['a body that is not JSON', vi.fn(async () => new Response('<html>'))],
    ['a failed request', vi.fn(async () => Promise.reject(new Error('offline')))],
  ])('is an error on %s', async (_name, request) => {
    expect(await fetchAccountState(request)).toEqual({ kind: 'error' })
  })
})

describe('dashboardRedirect', () => {
  it.each([
    ['created', '/account/pending'],
    ['pending', '/account/pending'],
    ['cancelled', '/account/cancelled'],
    ['trial', null],
    ['active', null],
    ['past_due', null],
    ['suspended', null],
  ])('sends %s to %s once a trial start was tried', (status, target) => {
    expect(dashboardRedirect(ok(status), true)).toBe(target)
  })

  it('keeps a created account until the trial start was tried', () => {
    expect(dashboardRedirect(ok('created'), false)).toBeNull()
    expect(dashboardRedirect(ok('pending'), false)).toBe('/account/pending')
  })

  it('goes nowhere while loading or after a failed load', () => {
    expect(dashboardRedirect({ kind: 'loading' }, false)).toBeNull()
    expect(dashboardRedirect({ kind: 'error' }, true)).toBeNull()
  })
})

describe('shouldStartTrial', () => {
  it.each(STATUSES)('is true for %s only when it is created', (status) => {
    expect(shouldStartTrial(ok(status), false)).toBe(status === 'created')
  })

  it('is never true a second time, so a failure cannot loop', () => {
    expect(shouldStartTrial(ok('created'), true)).toBe(false)
  })

  it('is false while loading or after a failed load', () => {
    expect(shouldStartTrial({ kind: 'loading' }, false)).toBe(false)
    expect(shouldStartTrial({ kind: 'error' }, false)).toBe(false)
  })
})

describe('startTrial', () => {
  it('posts once', async () => {
    const request = vi.fn(async () => new Response('{"status":"trial"}'))

    await startTrial(request)

    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      '/api/account/start-trial',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it.each([
    ['a refusal', vi.fn(async () => new Response('{}', { status: 403 }))],
    ['a server error', vi.fn(async () => new Response('{}', { status: 500 }))],
    ['a failed request', vi.fn(async () => Promise.reject(new Error('offline')))],
  ])('does not throw or retry on %s', async (_name, request) => {
    await expect(startTrial(request)).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('statusScreen', () => {
  it.each([
    ['created', 'created'],
    ['pending', 'pending'],
    ['cancelled', 'cancelled'],
    ['active', 'leave'],
    ['trial', 'open'],
    ['past_due', 'open'],
    ['suspended', 'open'],
  ])('shows %s as %s', (status, screen) => {
    expect(statusScreen(ok(status))).toBe(screen)
  })

  it('shows loading and error, and never leaves on either', () => {
    expect(statusScreen({ kind: 'loading' })).toBe('loading')
    expect(statusScreen({ kind: 'error' })).toBe('error')
  })

  it('cannot loop: no status is both sent away and sent back', () => {
    for (const status of STATUSES) {
      const away = dashboardRedirect(ok(status), true) !== null
      const back = statusScreen(ok(status)) === 'leave'
      expect(away && back, status).toBe(false)
    }
  })
})

describe('bannerFor', () => {
  it.each([
    ['suspended', 'suspended'],
    ['past_due', 'past_due'],
    ['active', null],
    ['trial', null],
    ['pending', null],
    ['cancelled', null],
  ])('for %s shows %s', (status, banner) => {
    expect(bannerFor(ok(status))).toBe(banner)
  })

  it('reports a failed load, and nothing while loading', () => {
    expect(bannerFor({ kind: 'error' })).toBe('error')
    expect(bannerFor({ kind: 'loading' })).toBeNull()
  })
})

// The response type stays assignable from the builder.
const typed: AccountStateResponse = state('active')
void typed
