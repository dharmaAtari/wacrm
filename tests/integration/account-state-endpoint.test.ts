import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appFetch } from './helpers/app'
import { createLogin, type Login } from './helpers/businesses'
import { admin, removeTestUsers } from './helpers/users'

// GET /api/account/state and the two status pages, against the running app.
// The status is set directly on the test's own account.

let owner: Login

beforeAll(async () => {
  owner = await createLogin()
})

afterAll(async () => {
  await removeTestUsers()
})

async function setStatus(status: string) {
  const { error } = await admin()
    .from('accounts')
    .update({ status })
    .eq('id', owner.accountId)
  if (error) throw new Error(`Setting the status: ${error.message}`)
}

describe('GET /api/account/state', () => {
  it.each([
    'created',
    'pending',
    'trial',
    'active',
    'past_due',
    'suspended',
    'cancelled',
  ])('answers %s with the status itself', async (status) => {
    await setStatus(status)

    const response = await appFetch('/api/account/state', owner.cookie)

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      status,
      writable: ['trial', 'active', 'past_due'].includes(status),
      plan: { id: expect.any(String), name: expect.any(String) },
      limits: { max_users: expect.any(Number), api_access: expect.any(Boolean) },
    })
  })

  it('answers 401 when signed out', async () => {
    expect((await appFetch('/api/account/state')).status).toBe(401)
  })
})

describe('the status pages', () => {
  it.each(['/account/pending', '/account/cancelled'])(
    'serves %s to a signed-in user and not to a visitor',
    async (path) => {
      await setStatus(path.endsWith('pending') ? 'pending' : 'cancelled')

      expect((await appFetch(path, owner.cookie)).status).toBe(200)
      const visitor = await appFetch(path)
      expect(visitor.status).toBe(307)
      expect(new URL(visitor.headers.get('location')!, 'http://x').pathname).toBe('/login')
    },
  )

  it('keeps an invite link open to a pending user', async () => {
    await setStatus('pending')

    expect((await appFetch('/join/abc123', owner.cookie)).status).toBe(200)
  })
})
