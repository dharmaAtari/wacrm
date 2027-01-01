import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appFetch, type AppRequest } from './helpers/app'
import {
  addMember,
  createInvitation,
  createLogin,
  rows,
  testIp,
  type Login,
} from './helpers/businesses'
import { admin, createTestUser, removeTestUsers, signIn } from './helpers/users'

// Sign-up, invite, redeem, remove and leave still work with account states.
// Statuses are set directly on the test's own accounts.

let owner: Login
let signUp: Login

/** A login as a sign-up leaves it: nobody has activated its account. */
async function createSignUp(): Promise<Login> {
  const user = await createTestUser({ activate: false })
  const session = await signIn(user.email, user.password)
  if (session.error) throw new Error(`Sign-in failed: ${session.error}`)
  return { ...user, cookie: session.cookie }
}

async function setStatus(accountId: string, status: 'active' | 'suspended') {
  const { error } = await admin().from('accounts').update({ status }).eq('id', accountId)
  if (error) throw new Error(`Setting the status: ${error.message}`)
}

async function call(path: string, login: Login, request: AppRequest = {}) {
  const response = await appFetch(path, login.cookie, request)
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { status: response.status, body }
}

const writeQuickReply = (login: Login) =>
  call('/api/quick-replies', login, {
    method: 'POST',
    body: { title: 'flows', content_text: 'flows' },
  })

const redeem = (token: string, login: Login) =>
  call(`/api/invitations/${token}/redeem`, login, { method: 'POST', ip: testIp() })

/** The account a login's profile is in, and that account's status. */
async function accountOf(login: Login) {
  const [profile] = await rows('profiles', 'user_id', login.id)
  const [account] = await rows('accounts', 'id', profile.account_id as string)
  return {
    id: profile.account_id as string,
    role: profile.account_role,
    status: account.status,
  }
}

beforeAll(async () => {
  owner = await createLogin()
  signUp = await createSignUp()
}, 60_000)

afterAll(async () => {
  await removeTestUsers()
}, 120_000)

describe('a new sign-up', () => {
  it('is pending and cannot write', async () => {
    expect((await accountOf(signUp)).status).toBe('pending')

    const got = await writeQuickReply(signUp)

    expect(got).toMatchObject({ status: 403, body: { code: 'account_pending' } })
    expect(await rows('quick_replies', 'account_id', signUp.accountId)).toEqual([])
  })

  it('can write once activated', async () => {
    await setStatus(signUp.accountId, 'active')

    expect((await writeQuickReply(signUp)).status).toBe(201)
  })
})

describe('an invitation', () => {
  it('can be redeemed by a pending user into an active account', async () => {
    const joiner = await createSignUp()
    const { token } = await createInvitation(owner)

    const got = await redeem(token, joiner)

    expect(got.status).toBe(200)
    expect(await accountOf(joiner)).toEqual({
      id: owner.accountId,
      role: 'agent',
      status: 'active',
    })
  })

  it('is refused by a suspended account', async () => {
    const joiner = await createSignUp()
    const { token } = await createInvitation(owner)
    await setStatus(owner.accountId, 'suspended')

    try {
      const got = await redeem(token, joiner)

      expect(got).toMatchObject({ status: 403, body: { code: 'account_suspended' } })
      expect((await accountOf(joiner)).id).toBe(joiner.accountId)
    } finally {
      await setStatus(owner.accountId, 'active')
    }
  })
})

describe('a member who is no longer in the account', () => {
  it.each(['removed', 'gone by themselves'])(
    'lands in a pending account they can read, when %s',
    async (how) => {
      const member = await addMember(owner)

      const got =
        how === 'removed'
          ? await call(`/api/account/members/${member.id}`, owner, { method: 'DELETE' })
          : await call('/api/account/leave', member, { method: 'POST' })

      expect(got.status).toBe(200)
      const now = await accountOf(member)
      expect(now.id).not.toBe(owner.accountId)
      expect(now).toMatchObject({ role: 'owner', status: 'pending' })
      expect(await call('/api/account/state', member)).toMatchObject({
        status: 200,
        body: { status: 'pending' },
      })
      expect(await call('/api/account', member)).toMatchObject({ status: 200 })
    },
  )
})
