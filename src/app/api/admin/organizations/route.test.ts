import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const requirePlatformAdmin = vi.hoisted(() => vi.fn())
const createOrganization = vi.hoisted(() => vi.fn())
const listOrganizations = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/platform-admin', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/auth/platform-admin')>()),
  requirePlatformAdmin,
}))
vi.mock('@/lib/admin/organizations', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/admin/organizations')>()),
  createOrganization,
  listOrganizations,
}))

import { OrganizationError } from '@/lib/admin/organizations'
import { MfaRequiredError, NotFoundError } from '@/lib/auth/platform-admin'
import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'

import { GET, POST } from './route'

const SITE = 'https://app.example.com'
const ADMIN = { userId: 'admin-1', email: 'admin@example.com', role: 'owner' as const }
const BODY = {
  name: 'Acme Foods',
  slug: 'acme',
  owner_name: 'Asha',
  owner_email: 'asha@acme.test',
  plan_id: 'starter',
  trial_days: 14,
}
const CREATED = { id: 'acc-1', slug: 'acme', status: 'created', setupEmailSent: true }

const post = (body: unknown = BODY, headers: Record<string, string> = {}) =>
  POST(
    new Request(`${SITE}/api/admin/organizations`, {
      method: 'POST',
      headers: { origin: SITE, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  )
const get = (query = '') => GET(new Request(`${SITE}/api/admin/organizations${query}`))

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
  vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
  __resetRateLimitForTests()
  requirePlatformAdmin.mockResolvedValue(ADMIN)
  createOrganization.mockResolvedValue(CREATED)
  listOrganizations.mockResolvedValue({ items: [], nextCursor: null })
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('POST /api/admin/organizations', () => {
  it('answers 201 for a new organization', async () => {
    const response = await post(BODY, { 'x-real-ip': '203.0.113.7', 'user-agent': 'Browser' })

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({
      id: 'acc-1',
      slug: 'acme',
      status: 'created',
      setup_email_sent: true,
    })
    expect(requirePlatformAdmin).toHaveBeenCalledWith({ role: 'owner' })
    expect(createOrganization).toHaveBeenCalledWith(
      ADMIN,
      {
        name: 'Acme Foods',
        slug: 'acme',
        ownerName: 'Asha',
        ownerEmail: 'asha@acme.test',
        planId: 'starter',
        trialDays: 14,
      },
      { ip: '203.0.113.7', userAgent: 'Browser' },
    )
  })

  it('answers 502 email_failed when the organization exists but the email did not go', async () => {
    createOrganization.mockResolvedValue({ ...CREATED, setupEmailSent: false })

    const response = await post()

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: 'email_failed', id: 'acc-1' })
  })

  it.each([
    [409, 'email_in_use'],
    [409, 'slug_taken'],
    [422, 'slug_reserved'],
    [409, 'new_orgs_paused'],
  ] as const)('answers %i %s', async (status, code) => {
    createOrganization.mockRejectedValue(new OrganizationError(code))

    const response = await post()
    const body = await response.json()

    expect(response.status).toBe(status)
    expect(body.code).toBe(code)
    expect(body.error).toEqual(expect.any(String))
    expect(body.error).not.toContain('Api.')
  })

  it('answers a generic 500 for anything else, and says nothing about it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    createOrganization.mockRejectedValue(new Error(`boom ${BODY.owner_email}`))

    const response = await post()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('boom')
    expect(JSON.stringify(log.mock.calls)).not.toContain(BODY.owner_email)
  })

  it.each([
    ['another origin', { origin: 'https://evil.example.com' }],
    ['a form post', { 'content-type': 'text/plain' }],
  ])('refuses %s with 403 and makes no call', async (_, headers) => {
    const response = await post(BODY, headers)

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'forbidden' })
    expect(createOrganization).not.toHaveBeenCalled()
  })

  it.each([
    [404, 'not_found', () => new NotFoundError()],
    [401, 'mfa_required', () => new MfaRequiredError()],
  ])('answers %i %s and makes no call', async (status, code, error) => {
    requirePlatformAdmin.mockRejectedValue(error())

    // From another origin too: a stranger must not learn there is a route.
    const response = await post(BODY, { origin: 'https://evil.example.com' })

    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code })
    expect(createOrganization).not.toHaveBeenCalled()
  })

  it.each([
    ['text that is not JSON', 'nope', ['name', 'slug', 'owner_name', 'owner_email']],
    ['a missing body field', { ...BODY, name: '' }, ['name']],
  ])('answers 422 for %s', async (_, body, fields) => {
    const response = await post(body)

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid', fields })
    expect(createOrganization).not.toHaveBeenCalled()
  })

  it('limits each admin', async () => {
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i += 1) await post()
    createOrganization.mockClear()

    expect((await post()).status).toBe(429)
    expect(createOrganization).not.toHaveBeenCalled()

    requirePlatformAdmin.mockResolvedValue({ ...ADMIN, userId: 'admin-2' })
    expect((await post()).status).toBe(201)
  })
})

describe('GET /api/admin/organizations', () => {
  it('lists with the search and cursor, in the names of the API', async () => {
    listOrganizations.mockResolvedValue({
      items: [
        {
          id: 'acc-1',
          name: 'Acme',
          slug: 'acme',
          status: 'created',
          planId: 'trial',
          ownerEmail: 'asha@acme.test',
          createdAt: '2027-01-01T00:00:00+00:00',
          trialEndsAt: null,
        },
      ],
      nextCursor: 'abc',
    })

    const response = await get('?search=ac&cursor=xyz')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      items: [
        {
          id: 'acc-1',
          name: 'Acme',
          slug: 'acme',
          status: 'created',
          plan_id: 'trial',
          owner_email: 'asha@acme.test',
          created_at: '2027-01-01T00:00:00+00:00',
          trial_ends_at: null,
        },
      ],
      next_cursor: 'abc',
    })
    expect(listOrganizations).toHaveBeenCalledWith(ADMIN, { search: 'ac', cursor: 'xyz' })
    // Reading is open to support admins too.
    expect(requirePlatformAdmin).toHaveBeenCalledWith()
  })

  it('passes the status and plan filters', async () => {
    await get('?status=trial&plan=starter')

    expect(listOrganizations).toHaveBeenCalledWith(ADMIN, { status: 'trial', plan: 'starter' })
  })

  it('answers 422 for a status there is none of', async () => {
    const actual = await vi.importActual<typeof import('@/lib/admin/organizations')>(
      '@/lib/admin/organizations',
    )
    listOrganizations.mockImplementation(actual.listOrganizations)

    const response = await get('?status=evil')

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'invalid' })
  })

  it('answers 404 to a non-admin and reads nothing', async () => {
    requirePlatformAdmin.mockRejectedValue(new NotFoundError())

    expect((await get()).status).toBe(404)
    expect(listOrganizations).not.toHaveBeenCalled()
  })
})
