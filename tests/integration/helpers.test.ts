import { afterAll, describe, expect, it } from 'vitest'
import { uploadMedia } from './helpers/businesses'
import { readEnv } from './helpers/env'
import {
  assertNoTestLogins,
  createTestUser,
  removeEach,
  removeTestUsers,
} from './helpers/users'

// The helpers hold the service-role key and delete rows, so their refusals
// are tested too.

const complete = {
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:45321',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  INTEGRATION_APP_URL: 'http://localhost:5600',
}

describe('integration settings', () => {
  it('accepts a local Supabase and app', () => {
    expect(readEnv(complete).supabaseUrl).toBe('http://127.0.0.1:45321')
  })

  it.each(Object.keys(complete))('refuses to run without %s', (name) => {
    expect(() => readEnv({ ...complete, [name]: '' })).toThrow(name)
  })

  it.each([
    'https://project.supabase.co',
    'http://localhost.example.com:45321',
    'http://localhost@example.com',
    'http://10.0.0.5:45321',
  ])('refuses a Supabase that is not on this machine: %s', (url) => {
    expect(() => readEnv({ ...complete, NEXT_PUBLIC_SUPABASE_URL: url })).toThrow(
      /NEXT_PUBLIC_SUPABASE_URL must be on this machine/
    )
  })

  it('refuses an app that is not on this machine', () => {
    expect(() =>
      readEnv({ ...complete, INTEGRATION_APP_URL: 'https://crm.example.com' })
    ).toThrow(/INTEGRATION_APP_URL must be on this machine/)
  })
})

describe('seeding stored files', () => {
  it('records each path before uploading, so a failed upload leaves none unknown', async () => {
    const recorded: { bucket: string; path: string }[] = []
    let uploads = 0

    await expect(
      uploadMedia({ accountId: 'acc', id: 'user' }, recorded, async () => {
        if (++uploads === 2) throw new Error('second upload failed')
      })
    ).rejects.toThrow('second upload failed')
    expect(recorded.map((file) => file.bucket)).toEqual(['chat-media', 'flow-media'])
  })
})

describe('removing test records', () => {
  it('tries every id and then reports all the failures', async () => {
    const tried: string[] = []

    await expect(
      removeEach(['one', 'two', 'three'], async (id) => {
        tried.push(id)
        if (id !== 'two') throw new Error(`no ${id}`)
      })
    ).rejects.toThrow('no one; no three')
    expect(tried).toEqual(['one', 'two', 'three'])
  })
})

describe('leftover test logins', () => {
  afterAll(removeTestUsers)

  it('stops a run while one exists, and none is left after clean-up', async () => {
    const user = await createTestUser()

    await expect(assertNoTestLogins()).rejects.toThrow(user.id)
    await expect(assertNoTestLogins()).rejects.toThrow(/account before the login/)

    await removeTestUsers()
    await expect(assertNoTestLogins()).resolves.toBeUndefined()
  })
})
