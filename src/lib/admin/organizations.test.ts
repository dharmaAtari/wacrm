import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Result = { data?: unknown; error?: unknown; count?: number | null }

const db = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  queries: [] as { table: string; calls: unknown[][] }[],
  rpc: vi.fn(),
  createUser: vi.fn(),
  listUsers: vi.fn(),
  deleteUser: vi.fn(),
  resetPasswordForEmail: vi.fn(),
}))

// A query builder that records what it was asked and answers per table.
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const query = { table, calls: [] as unknown[][] }
      db.queries.push(query)
      const builder: Record<string, unknown> = {
        then: (resolve: (value: unknown) => void) => resolve(db.results[table]),
        maybeSingle: async () => db.results[table],
      }
      for (const method of ['select', 'eq', 'neq', 'in', 'or', 'order', 'limit']) {
        builder[method] = (...args: unknown[]) => {
          query.calls.push([method, ...args])
          return builder
        }
      }
      return builder
    },
    rpc: db.rpc,
    auth: {
      admin: {
        createUser: db.createUser,
        listUsers: db.listUsers,
        deleteUser: db.deleteUser,
      },
      resetPasswordForEmail: db.resetPasswordForEmail,
    },
  }),
}))

import {
  createOrganization,
  listOrganizations,
  OrganizationError,
  parseCreateOrganization,
} from './organizations'

const ADMIN = { userId: 'admin-1', email: 'admin@example.com', role: 'owner' as const }
const META = { ip: '203.0.113.7', userAgent: 'Browser' }
const INPUT = {
  name: 'Acme Foods',
  slug: 'acme',
  ownerName: 'Asha',
  ownerEmail: 'asha@acme.test',
  planId: 'trial',
  trialDays: 14,
}
const EMAIL = INPUT.ownerEmail

const result = (table: string, value: Result) => {
  db.results[table] = { data: null, error: null, ...value }
}
const rpcAnswers = (provision: Result, discard: Result = { data: true }) =>
  db.rpc.mockImplementation(async (name: string) => ({
    data: null,
    error: null,
    ...(name === 'admin_provision_account' ? provision : discard),
  }))
const dbError = (message: string, code = '22023') => ({ error: { code, message } })
const SLUG_TAKEN = dbError(
  'duplicate key value violates unique constraint "accounts_slug_key"',
  '23505',
)

const existingUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-9',
  email: EMAIL,
  app_metadata: { provisioned_by_admin: 'admin-0' },
  last_sign_in_at: null,
  ...overrides,
})

/** The email already has a login: createUser refuses, listUsers finds it. */
function alreadyRegistered(user = existingUser()) {
  db.createUser.mockResolvedValue({
    data: { user: null },
    error: { code: 'email_exists', status: 422, message: `${EMAIL} already registered` },
  })
  db.listUsers.mockImplementation(async ({ page }: { page: number }) => ({
    data: { users: page === 1 ? [{ id: 'other', email: 'x@y.test' }] : page === 2 ? [user] : [] },
    error: null,
  }))
  result('accounts', { data: { id: 'acc-9', status: 'pending' } })
}

const rpcNames = () => db.rpc.mock.calls.map(([name]) => name)

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => undefined,
    (err: unknown) => err,
  )
  expect(error).toBeInstanceOf(Error)
  return error instanceof OrganizationError ? `${error.status} ${error.code}` : 'other'
}

let logged: string

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://app.example.com')
  db.results = {}
  db.queries = []
  result('plans', { data: { id: 'trial' } })
  result('accounts', { data: null })
  result('profiles', { count: 0 })
  result('contacts', { count: 0 })
  result('whatsapp_config', { count: 0 })
  rpcAnswers({ data: 'acc-1' })
  db.createUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
  db.deleteUser.mockResolvedValue({ data: {}, error: null })
  db.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null })
  logged = ''
  for (const method of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logged += JSON.stringify(args)
    })
  }
})

afterEach(() => {
  expect(logged).not.toContain(EMAIL)
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('createOrganization', () => {
  it('creates the login and the organization and sends the setup email', async () => {
    await expect(createOrganization(ADMIN, INPUT, META)).resolves.toEqual({
      id: 'acc-1',
      slug: 'acme',
      status: 'created',
      setupEmailSent: true,
    })

    expect(db.createUser).toHaveBeenCalledWith({
      email: EMAIL,
      email_confirm: true,
      user_metadata: { full_name: 'Asha' },
      app_metadata: { provisioned_by_admin: 'admin-1' },
    })
    expect(db.rpc).toHaveBeenCalledWith('admin_provision_account', {
      p_admin_user_id: 'admin-1',
      p_owner_user_id: 'user-1',
      p_owner_name: 'Asha',
      p_owner_email: EMAIL,
      p_name: 'Acme Foods',
      p_slug: 'acme',
      p_plan_id: 'trial',
      p_trial_days: 14,
      p_ip: '203.0.113.7',
      p_user_agent: 'Browser',
    })
    expect(db.resetPasswordForEmail).toHaveBeenCalledWith(EMAIL, {
      redirectTo: 'https://app.example.com/auth/callback?next=/reset-password',
    })
    expect(db.deleteUser).not.toHaveBeenCalled()
  })

  it('refuses an unknown plan before making a login', async () => {
    result('plans', { data: null })

    const run = createOrganization(ADMIN, INPUT, META)

    await expect(run).rejects.toMatchObject({ status: 422, code: 'invalid', fields: ['plan_id'] })
    expect(db.createUser).not.toHaveBeenCalled()
  })

  it('stops on any other sign-up error and deletes nothing', async () => {
    db.createUser.mockResolvedValue({
      data: { user: null },
      error: { code: 'unexpected_failure', status: 500, message: EMAIL },
    })

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('other')
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.deleteUser).not.toHaveBeenCalled()
  })

  it.each([
    ['a login no admin made', existingUser({ app_metadata: {} })],
    ['a login with no metadata', existingUser({ app_metadata: undefined })],
    ['a stamped login that has signed in', existingUser({ last_sign_in_at: '2027-01-01T00:00:00Z' })],
  ])('refuses %s and touches nothing', async (_, user) => {
    alreadyRegistered(user)

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('409 email_in_use')
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.deleteUser).not.toHaveBeenCalled()
    expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
  })

  it.each([
    ['is not pending', 'accounts', { data: { id: 'acc-9', status: 'created' } }],
    ['has another member', 'profiles', { count: 1 }],
    ['has a contact', 'contacts', { count: 1 }],
    ['has a WhatsApp connection', 'whatsapp_config', { count: 1 }],
  ])('refuses a stamped login whose organization %s', async (_, table, value) => {
    alreadyRegistered()
    result(table, value)

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('409 email_in_use')
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.deleteUser).not.toHaveBeenCalled()
  })

  it.each(['accounts', 'profiles', 'contacts', 'whatsapp_config'])(
    'does not adopt when %s cannot be read',
    async (table) => {
      alreadyRegistered()
      result(table, { error: { code: 'XX000' }, count: null })

      expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('other')
      expect(db.rpc).not.toHaveBeenCalled()
      expect(db.deleteUser).not.toHaveBeenCalled()
    },
  )

  it('adopts a stamped, unused login', async () => {
    alreadyRegistered()

    await expect(createOrganization(ADMIN, INPUT, META)).resolves.toMatchObject({ id: 'acc-1' })
    expect(db.rpc.mock.calls[0][1]).toMatchObject({ p_owner_user_id: 'user-9' })
    for (const table of ['profiles', 'contacts', 'whatsapp_config']) {
      const query = db.queries.find((q) => q.table === table)
      expect(query?.calls[0][2], table).toEqual({ count: 'exact', head: true })
      expect(query?.calls, table).toContainEqual(['eq', 'account_id', 'acc-9'])
    }
  })

  it('adopts a stamped login that the sign-up trigger left without an organization', async () => {
    alreadyRegistered()
    result('accounts', { data: null })

    await expect(createOrganization(ADMIN, INPUT, META)).resolves.toMatchObject({ id: 'acc-1' })
  })

  it('refuses when the registered login cannot be found', async () => {
    alreadyRegistered()
    db.listUsers.mockResolvedValue({ data: { users: [] }, error: null })

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('409 email_in_use')
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['a taken slug', SLUG_TAKEN, '409 slug_taken'],
    ['a reserved slug', dbError('slug_reserved'), '422 slug_reserved'],
    ['paused sign-ups', dbError('new_orgs_paused'), '409 new_orgs_paused'],
    ['an owner who is a platform admin', dbError('owner_is_platform_admin'), '409 email_in_use'],
    ['an owner in another organization', dbError('owner_in_other_account'), '409 email_in_use'],
    [
      'an organization already provisioned',
      dbError('account_already_provisioned', '23505'),
      '409 email_in_use',
    ],
    ['an unknown database error', dbError(`boom ${EMAIL}`, 'XX000'), 'other'],
  ])('on %s removes the login it made', async (_, error, expected) => {
    rpcAnswers(error)

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe(expected)
    expect(db.rpc).toHaveBeenCalledWith('discard_empty_pending_account', {
      p_owner_user_id: 'user-1',
    })
    expect(db.deleteUser).toHaveBeenCalledWith('user-1')
    expect(db.resetPasswordForEmail).not.toHaveBeenCalled()
  })

  it.each([
    ['says no', { data: false }],
    ['says nothing', { data: null }],
    ['says something else', { data: 'true' }],
    ['fails', { data: true, error: { code: 'XX000', message: EMAIL } }],
  ])('keeps the login when the discard %s', async (_, discard) => {
    rpcAnswers(SLUG_TAKEN, discard)

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('other')
    expect(db.deleteUser).not.toHaveBeenCalled()
  })

  it('never removes or discards an adopted login', async () => {
    alreadyRegistered()
    rpcAnswers(SLUG_TAKEN)

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('409 slug_taken')
    expect(rpcNames()).toEqual(['admin_provision_account'])
    expect(db.deleteUser).not.toHaveBeenCalled()
  })

  it('still reports the reason when the login cannot be deleted', async () => {
    rpcAnswers(SLUG_TAKEN)
    db.deleteUser.mockResolvedValue({ data: null, error: { code: 'x', message: EMAIL } })

    expect(await refusal(createOrganization(ADMIN, INPUT, META))).toBe('409 slug_taken')
  })

  it.each([
    ['answers with an error', () => db.resetPasswordForEmail.mockResolvedValue({ error: { code: 'x', message: EMAIL } })],
    ['throws', () => db.resetPasswordForEmail.mockRejectedValue(new Error(EMAIL))],
  ])('keeps the organization when the email service %s', async (_, fail) => {
    fail()

    await expect(createOrganization(ADMIN, INPUT, META)).resolves.toMatchObject({
      id: 'acc-1',
      setupEmailSent: false,
    })
    expect(rpcNames()).toEqual(['admin_provision_account'])
    expect(db.deleteUser).not.toHaveBeenCalled()
  })
})

describe('parseCreateOrganization', () => {
  const BODY = { name: ' Acme ', slug: 'acme', owner_name: 'Asha', owner_email: ' Asha@Acme.Test ' }

  it('trims, lower-cases the email and fills the defaults', () => {
    expect(parseCreateOrganization(BODY)).toEqual({
      name: 'Acme',
      slug: 'acme',
      ownerName: 'Asha',
      ownerEmail: 'asha@acme.test',
      planId: 'trial',
      trialDays: 14,
    })
    expect(parseCreateOrganization({ ...BODY, plan_id: 'pro', trial_days: 0 })).toMatchObject({
      planId: 'pro',
      trialDays: 0,
    })
    expect(parseCreateOrganization({ ...BODY, trial_days: 90 })).toMatchObject({ trialDays: 90 })
  })

  it.each([
    ['name', { name: ' ' }],
    ['name', { name: 'a'.repeat(101) }],
    ['name', { name: 'a\u0000b' }],
    ['name', { name: 7 }],
    ['slug', { slug: 'ab' }],
    ['slug', { slug: 'Acme' }],
    ['slug', { slug: '-acme' }],
    ['slug', { slug: 'a'.repeat(41) }],
    ['owner_name', { owner_name: '' }],
    ['owner_email', { owner_email: 'asha' }],
    ['owner_email', { owner_email: 'a b@c.test' }],
    ['owner_email', { owner_email: `${'a'.repeat(250)}@c.test` }],
    ['plan_id', { plan_id: '' }],
    ['plan_id', { plan_id: 3 }],
    ['trial_days', { trial_days: -1 }],
    ['trial_days', { trial_days: 91 }],
    ['trial_days', { trial_days: 1.5 }],
    ['trial_days', { trial_days: '14' }],
  ])('refuses a bad %s: %j', (field, patch) => {
    expect(() => parseCreateOrganization({ ...BODY, ...patch })).toThrow(
      expect.objectContaining({ status: 422, code: 'invalid', fields: [field] }),
    )
  })

  it('refuses a body that is not an object', () => {
    for (const body of [null, 'x', 5, []]) {
      expect(() => parseCreateOrganization(body), JSON.stringify(body)).toThrow(OrganizationError)
    }
  })
})

describe('listOrganizations', () => {
  const ID = '11111111-1111-1111-1111-111111111111'
  const account = (n: number) => ({
    id: `${ID.slice(0, -2)}${String(n).padStart(2, '0')}`,
    name: `Org ${n}`,
    slug: `org-${n}`,
    status: 'created',
    plan_id: 'trial',
    owner_user_id: `user-${n}`,
    created_at: '2027-01-01T12:00:00.123456+00:00',
    trial_ends_at: null,
  })
  const calls = () => db.queries.find((q) => q.table === 'accounts')!.calls

  it('returns the newest first, with the owner email', async () => {
    result('accounts', { data: [account(1)] })
    result('profiles', { data: [{ user_id: 'user-1', email: 'one@example.test' }] })

    await expect(listOrganizations(ADMIN, {})).resolves.toEqual({
      items: [
        {
          id: account(1).id,
          name: 'Org 1',
          slug: 'org-1',
          status: 'created',
          planId: 'trial',
          ownerEmail: 'one@example.test',
          createdAt: account(1).created_at,
          trialEndsAt: null,
        },
      ],
      nextCursor: null,
    })
    expect(calls()).toContainEqual(['order', 'created_at', { ascending: false }])
    expect(calls()).toContainEqual(['order', 'id', { ascending: false }])
    expect(calls()).toContainEqual(['limit', 51])
  })

  it('returns 50 and a cursor that continues after the last one', async () => {
    result('accounts', { data: Array.from({ length: 51 }, (_, n) => account(n + 1)) })
    result('profiles', { data: [] })

    const first = await listOrganizations(ADMIN, {})
    expect(first.items).toHaveLength(50)
    expect(first.items[0].ownerEmail).toBeNull()

    db.queries = []
    result('accounts', { data: [] })
    await listOrganizations(ADMIN, { cursor: first.nextCursor! })

    const { created_at: at, id } = account(50)
    expect(calls()).toContainEqual([
      'or',
      `created_at.lt."${at}",and(created_at.eq."${at}",id.lt.${id})`,
    ])
  })

  it('searches name and slug without letting the text change the filter', async () => {
    result('accounts', { data: [] })

    await listOrganizations(ADMIN, { search: 'a_%*"),id.neq.(x' })

    const pattern = '"%a\\\\_\\\\%\\"),id.neq.(x%"'
    expect(calls()).toContainEqual(['or', `name.ilike.${pattern},slug.ilike.${pattern}`])
  })

  it('filters by status and plan', async () => {
    result('accounts', { data: [] })

    await listOrganizations(ADMIN, { status: 'past_due', plan: 'starter' })

    expect(calls()).toContainEqual(['eq', 'status', 'past_due'])
    expect(calls()).toContainEqual(['eq', 'plan_id', 'starter'])
  })

  it.each([
    ['status', { status: 'evil' }],
    ['status', { status: '' }],
    ['plan', { plan: '' }],
    ['plan', { plan: 'a'.repeat(101) }],
  ])('refuses a bad %s and reads nothing', async (field, filter) => {
    await expect(listOrganizations(ADMIN, filter)).rejects.toMatchObject({
      status: 422,
      fields: [field],
    })
    expect(db.queries).toEqual([])
  })

  it('refuses a cursor it did not make', async () => {
    for (const cursor of ['x', Buffer.from('2027,id.neq.1|x').toString('base64url')]) {
      await expect(listOrganizations(ADMIN, { cursor }), cursor).rejects.toMatchObject({
        status: 422,
        fields: ['cursor'],
      })
    }
    expect(db.queries).toEqual([])
  })

  it('fails when a read fails', async () => {
    result('accounts', { error: { code: 'XX000' } })

    expect(await refusal(listOrganizations(ADMIN, {}))).toBe('other')
  })
})
