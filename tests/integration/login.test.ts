import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appFetch } from './helpers/app'
import { createTestUser, removeTestUsers, signIn, type TestUser } from './helpers/users'

describe('signing in to the running app', () => {
  let user: TestUser

  beforeAll(async () => {
    user = await createTestUser()
  })

  afterAll(removeTestUsers)

  it('answers GET /api/account with the signed-in user’s own account', async () => {
    const session = await signIn(user.email, user.password)
    expect(session.error).toBeNull()

    const response = await appFetch('/api/account', session.cookie)

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      account?: { id?: string }
      role?: string
    }
    // Only these two, so a wrong account's details are never printed.
    expect([body.account?.id, body.role]).toEqual([user.accountId, 'owner'])
  })

  it('refuses a wrong password', async () => {
    const session = await signIn(user.email, `${user.password}-wrong`)

    expect(session.error).toBe('invalid_credentials')
    expect(session.cookie.length).toBe(0)
  })

  it('answers GET /api/account with 401 when signed out', async () => {
    const response = await appFetch('/api/account')

    expect(response.status).toBe(401)
  })

  it('sends a signed-out visitor from /dashboard to /login', async () => {
    const response = await appFetch('/dashboard')

    expect(response.status).toBe(307)
    const location = new URL(response.headers.get('location') ?? '', 'http://none')
    expect(location.pathname).toBe('/login')
  })

  it('answers a signed-out GET /api/whatsapp/config with 401', async () => {
    const response = await appFetch('/api/whatsapp/config')

    expect(response.status).toBe(401)
  })
})
