import { randomUUID } from 'node:crypto'
import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'
import { readEnv } from './env'

const TEST_DOMAIN = '@integration.test'

export interface TestUser {
  id: string
  email: string
  password: string
  accountId: string
}

/** Logins made by this test file and not yet removed. */
const created = new Set<string>()

/** The service-role client, for seeding and reading the tests' own rows. */
export function admin() {
  const { supabaseUrl, serviceKey } = readEnv()
  return createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
}

/** Fails when a test login is already there, from another or a broken run. */
export async function assertNoTestLogins(): Promise<void> {
  const client = admin()
  const perPage = 200
  const found: string[] = []

  for (let page = 1; ; page++) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage })
    if (error) throw new Error(`Could not list logins: ${error.message}`)
    for (const user of data.users) {
      if (user.email?.endsWith(TEST_DOMAIN)) found.push(user.id)
    }
    if (data.users.length < perPage) break
  }

  if (found.length > 0) {
    throw new Error(
      `${TEST_DOMAIN} logins already exist. Remove them by id first, the account before the login: ${found.join(', ')}`
    )
  }
}

/**
 * A confirmed login. The signup trigger creates its account, set active here
 * unless the test wants it as a sign-up leaves it.
 */
export async function createTestUser({ activate = true } = {}): Promise<TestUser> {
  const client = admin()
  const email = `${randomUUID()}${TEST_DOMAIN}`
  const password = randomUUID()

  const { data, error } = await client.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  })
  if (error) throw new Error(`Could not create a test login: ${error.message}`)
  const id = data.user.id
  // Recorded before anything else can fail, so clean-up still finds it.
  created.add(id)

  const account = await client
    .from('accounts')
    .select('id')
    .eq('owner_user_id', id)
    .single()
  if (account.error) {
    throw new Error(`The test login got no account: ${account.error.message}`)
  }

  // A new sign-up is pending and may not write. This is the test's own account.
  if (activate) {
    const activated = await client
      .from('accounts')
      .update({ status: 'active' })
      .eq('id', account.data.id)
    if (activated.error) {
      throw new Error(`Could not activate the test account: ${activated.error.message}`)
    }
  }

  return { id, email, password, accountId: account.data.id }
}

/**
 * Signs in the way the app does. `cookie` is the Cookie header for the
 * session, empty when sign-in was refused; `error` is Supabase's error code.
 */
export async function signIn(
  email: string,
  password: string
): Promise<{ cookie: string; error: string | null }> {
  const { supabaseUrl, anonKey } = readEnv()
  const jar = new Map<string, string>()
  const client = createServerClient(supabaseUrl, anonKey, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const { name, value } of cookies) jar.set(name, value)
      },
    },
  })

  const { error } = await client.auth.signInWithPassword({ email, password })

  return {
    cookie: [...jar]
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join('; '),
    error: error ? (error.code ?? error.message) : null,
  }
}

/** Runs `remove` for every id, then throws one error listing all failures. */
export async function removeEach(
  ids: Iterable<string>,
  remove: (id: string) => Promise<void>
): Promise<void> {
  const failures: string[] = []
  for (const id of ids) {
    try {
      await remove(id)
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err))
    }
  }
  if (failures.length > 0) throw new Error(failures.join('; '))
}

/**
 * Removes the logins this file created, and their accounts, by exact id.
 * The account goes first: it holds a restricting link to its owner.
 */
export async function removeTestUsers(): Promise<void> {
  const client = admin()

  await removeEach([...created], async (id) => {
    const accounts = await client.from('accounts').delete().eq('owner_user_id', id)
    if (accounts.error) {
      throw new Error(`Could not remove the account of ${id}: ${accounts.error.message}`)
    }
    const { error } = await client.auth.admin.deleteUser(id)
    if (error) throw new Error(`Could not remove login ${id}: ${error.message}`)
    created.delete(id)
  })
}
