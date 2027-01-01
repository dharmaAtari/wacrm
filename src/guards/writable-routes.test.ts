import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { TREE_TIMEOUT, methodCalls, routeFiles } from './route-methods'

// A business that is suspended, pending or cancelled must not be able to act
// through any route (phase 2, task 3). Every method that changes or sends
// something calls a check that refuses an account that may not write, unless it
// is listed below with the reason.
//
// What this does NOT show: the same limits as route-auth.test.ts, and that a
// route which reads with `getCurrentAccount` really only reads.

/** Checks that refuse an account that is not writable. */
const WRITABLE = ['requireWritable', 'requireApiKey', 'requireTemplateAdmin']
/** Checks that answer whatever the account's status. */
const ANY_STATE = ['getCurrentAccountAnyState', 'requireRoleAnyState']
/** Checks that refuse a cancelled account. */
const READABLE = [...WRITABLE, 'requireRole', 'getCurrentAccount']

/** The only routes that may skip the status: safety actions and the state itself. */
const ANY_STATE_ROUTES: Record<string, string> = {
  'account/api-keys/[id]/route.ts DELETE': 'Revoking a key stops access.',
  'account/invitations/[id]/route.ts DELETE': 'Revoking an invite stops access.',
  'account/members/[userId]/route.ts DELETE': 'Removing a person stops access.',
  'account/leave/route.ts POST': 'A person may always leave.',
  'account/transfer-ownership/route.ts POST':
    'Handing the account to someone else, for example when the owner leaves.',
  'account/route.ts PATCH': 'Renaming the account sends nothing and grants nothing.',
  'account/state/route.ts GET':
    'Says why an account cannot be used; reads its own status, plan and limits only.',
}

/** Writing methods gated somewhere other than in the route. */
const GATED_ELSEWHERE: Record<string, string> = {
  'account/start-trial/route.ts POST':
    'A created account may not write yet; start_trial_if_created moves only created, and only for its owner.',
  'invitations/[token]/redeem/route.ts POST':
    'redeem_invitation refuses an inviting account that is not writable.',
  'whatsapp/webhook/route.ts POST':
    'Meta delivers here and has no session; the account status is applied by the engines.',
}

/** GET methods that act: they call Meta to change or check something. */
const ACTING_GETS = [
  'whatsapp/config/verify-registration/route.ts GET',
  'whatsapp/health/route.ts GET',
]

/** Reads made with the service role, which row-level security cannot refuse. */
const SERVICE_ROLE_READS = [
  'media/[bucket]/[...path]/route.ts GET',
  'whatsapp/media/[mediaId]/route.ts GET',
  'whatsapp/config/route.ts GET',
  'ai/config/route.ts GET',
]

/** API routes that may serve a key whose account is not writable. */
const NOT_WRITABLE_KEY_ROUTES: Record<string, string> = {
  'v1/webhooks/route.ts': 'Listing endpoints, so that one can be stopped.',
  'v1/webhooks/[id]/route.ts': 'Reading, switching off and deleting an endpoint.',
}

const WRITING = /^(POST|PUT|PATCH|DELETE|\*)$/

function inspect(files: Map<string, string>) {
  const calls = new Map<string, Set<string>>()
  for (const [path, source] of files) {
    for (const [method, { checks }] of methodCalls(path, source)) {
      calls.set(`${path} ${method}`, checks)
    }
  }
  const has = (key: string, names: string[]) =>
    names.some((name) => calls.get(key)?.has(name))
  // The admin API belongs to no account, so no account status applies to it.
  const isAdmin = (key: string) =>
    key.startsWith('admin/') && has(key, ['requirePlatformAdmin'])
  const writing = [...calls.keys()].filter(
    (key) => WRITING.test(key.slice(key.lastIndexOf(' ') + 1)) || ACTING_GETS.includes(key),
  )

  return {
    writing,
    /** Writing methods that no writable check covers. */
    open: writing.filter(
      (key) =>
        !has(key, WRITABLE) &&
        !isAdmin(key) &&
        !(key in ANY_STATE_ROUTES) &&
        !(key in GATED_ELSEWHERE),
    ),
    /** Methods that skip the status without being named. */
    anyState: [...calls.keys()].filter(
      (key) => has(key, ANY_STATE) && !(key in ANY_STATE_ROUTES),
    ),
    /** Named safety actions that are gone, or that a status would still refuse. */
    staleAnyState: Object.keys(ANY_STATE_ROUTES).filter(
      (key) => !has(key, ANY_STATE) || has(key, READABLE),
    ),
    staleElsewhere: Object.keys(GATED_ELSEWHERE).filter(
      (key) => !calls.has(key) || has(key, WRITABLE),
    ),
    unreadable: SERVICE_ROLE_READS.filter((key) => !has(key, READABLE)),
    goneActingGets: ACTING_GETS.filter((key) => !calls.has(key)),
  }
}

const IMPORTS = `
  import {
    requireRole,
    requireWritable,
    getCurrentAccountAnyState,
    requireRoleAnyState,
  } from '@/lib/auth/account'
  import {
    requirePlatformAdmin,
    requirePlatformAdminEnrolment,
  } from '@/lib/auth/platform-admin'
`

describe('writable-routes guard', () => {
  it('fails a writing method that has neither a writable nor an API key check', () => {
    const fixture = new Map([
      [
        'a/route.ts',
        `${IMPORTS}
         export async function GET() { await requireRole('viewer') }
         export async function POST() { await requireRole('agent') }
         export async function PUT() { await requireWritable('agent') }
         export async function PATCH() {}
         export async function DELETE() { await requireRoleAnyState('admin') }`,
      ],
    ])
    const found = inspect(fixture)

    expect(found.open).toEqual(['a/route.ts POST', 'a/route.ts PATCH', 'a/route.ts DELETE'])
    expect(found.anyState).toEqual(['a/route.ts DELETE'])
  })

  it('refuses the any-state check on a route that is not named, reads included', () => {
    const fixture = new Map([
      [
        'a/route.ts',
        `${IMPORTS}
         export async function GET() { await getCurrentAccountAnyState() }`,
      ],
    ])

    expect(inspect(fixture).anyState).toEqual(['a/route.ts GET'])
  })

  it('takes the platform-admin check for a write under admin/ only', () => {
    const fixture = new Map([
      [
        'admin/a/route.ts',
        `${IMPORTS}
         export async function POST() { await requirePlatformAdmin({ role: 'owner' }) }
         export async function PUT() { await requirePlatformAdminEnrolment() }
         export async function DELETE() { await requireRole('owner') }`,
      ],
      ['a/route.ts', `${IMPORTS}\n export async function POST() { await requirePlatformAdmin() }`],
    ])

    expect(inspect(fixture).open).toEqual([
      'admin/a/route.ts PUT',
      'admin/a/route.ts DELETE',
      'a/route.ts POST',
    ])
  })

  describe('the API routes', () => {
    let files: Map<string, string>
    let found: ReturnType<typeof inspect>

    beforeAll(() => {
      files = routeFiles()
      found = inspect(files)
    }, TREE_TIMEOUT)

    it('has at least 30 writing methods to check', () => {
      expect(found.writing.length).toBeGreaterThanOrEqual(30)
    })

    it('has no writing method that a suspended account could use', () => {
      expect(found.open.sort()).toEqual([])
    })

    it('skips the status only on the named safety actions', () => {
      expect(found.anyState.sort()).toEqual([])
      expect(found.staleAnyState).toEqual([])
    })

    it('has no stale entry on the other lists', () => {
      expect(found.staleElsewhere).toEqual([])
      expect(found.goneActingGets).toEqual([])
    })

    it('refuses a cancelled account on every service-role read', () => {
      expect(found.unreadable).toEqual([])
    })

    it('lets only the webhook routes serve a key that may not write', () => {
      const using = [...files]
        .filter(([, source]) => source.includes('allowNotWritable'))
        .map(([path]) => path)

      expect(using.sort()).toEqual(Object.keys(NOT_WRITABLE_KEY_ROUTES).sort())
    })

    it('gates the template routes helper', () => {
      const path = fileURLToPath(
        new URL('../lib/whatsapp/template-route-helpers.ts', import.meta.url),
      )
      const calls = methodCalls(path, readFileSync(path, 'utf8'), /^requireTemplateAdmin$/)

      expect([...(calls.get('requireTemplateAdmin')?.checks ?? [])]).toEqual(['requireWritable'])
    })
  })
})
