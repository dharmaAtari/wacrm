import { beforeAll, describe, expect, it } from 'vitest'
import {
  TREE_TIMEOUT,
  methodCalls,
  serverActionCalls,
  sourceFiles,
} from './route-methods'

// Every admin page checks for a platform admin itself (phase 3, task 4): the
// proxy is not the only line, and a layout does not run again on every
// navigation. Only the two-factor page may use the enrolment check, which does
// not ask for two-factor. Under app/admin, with or without route groups in
// front: a parallel `default` file and every server action call
// `requirePlatformAdmin`, and there is no route file.
//
// What this does NOT show: the same limits as route-auth.test.ts (a caught
// refusal passes, so does a call in a branch that never runs), nothing about
// layouts, templates or other special files, nothing about an admin folder
// reached through a parallel slot (app/@x/admin), and nothing about server
// actions written outside app/admin.

const ADMIN = /^app\/(\([^/]*\)\/)*admin\//
const PAGE = /\/page\.[cm]?[jt]sx?$/
const DEFAULT = /\/default\.[cm]?[jt]sx?$/
const MFA = 'app/admin/mfa/'
const ENROLMENT = 'requirePlatformAdminEnrolment'
/** Where the enrolment check is written and where its name is listed. */
const DEFINES = ['lib/auth/platform-admin.ts', 'guards/route-methods.ts']

/**
 * Admin pages and `default` files whose default export does not make the check
 * it must.
 */
function unchecked(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path]) => ADMIN.test(path) && (PAGE.test(path) || DEFAULT.test(path)))
    .filter(([path, source]) => {
      const enrolmentAllowed = path.startsWith(MFA) && PAGE.test(path)
      const calls = methodCalls(path, source, /^default$/)
      return ![...calls.values()].every(
        ({ checks }) =>
          checks.has('requirePlatformAdmin') || (enrolmentAllowed && checks.has(ENROLMENT)),
      )
    })
    .map(([path]) => path)
}

/** Files outside the two-factor page that name the enrolment check. */
function enrolmentElsewhere(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path]) => !path.startsWith(MFA) && !DEFINES.includes(path))
    .filter(([, source]) => source.includes(ENROLMENT))
    .map(([path]) => path)
}

/** Route files under app/admin: the admin routes belong under app/api/admin/. */
function adminRoutes(files: Map<string, string>): string[] {
  return [...files.keys()].filter(
    (path) => ADMIN.test(path) && /\/route\.[cm]?[jt]sx?$/.test(path),
  )
}

/** Files under app/admin with a server action that does not make the check. */
function uncheckedActions(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path]) => ADMIN.test(path))
    .filter(([path, source]) =>
      serverActionCalls(path, source).some(({ checks }) => !checks.has('requirePlatformAdmin')),
    )
    .map(([path]) => path)
}

const page = (name: string, body = `await ${name}()`) =>
  `import { ${name} } from '@/lib/auth/platform-admin'
   export default async function Page() { ${body}; return null }`

describe('admin-pages guard', () => {
  it('fails a page that does not call the check', () => {
    const fixture = new Map([
      ['app/admin/page.tsx', 'export default function Page() { return null }'],
      ['app/admin/a/page.tsx', page('requirePlatformAdmin', 'requirePlatformAdmin()')],
      [
        'app/admin/b/page.tsx',
        `import { requireRole } from '@/lib/auth/account'
         export default async function Page() { await requireRole('owner'); return null }`,
      ],
      [
        'app/admin/c/page.tsx',
        `import { requirePlatformAdmin } from './fake'
         export default async function Page() { await requirePlatformAdmin(); return null }`,
      ],
      [
        'app/admin/d/page.tsx',
        `${page('requirePlatformAdmin', '')}
         export async function generateMetadata() { await requirePlatformAdmin() }`,
      ],
      ['app/admin/e/page.tsx', "export { default } from '../a/page'"],
      ['app/admin/f/page.tsx', 'export const x = 1'],
      ['app/admin/[id]/page.tsx', page('requirePlatformAdminEnrolment')],
      ['app/admin/mfa/page.tsx', 'export default function Page() { return null }'],
    ])

    expect(unchecked(fixture)).toEqual([...fixture.keys()])
  })

  it('passes a checked page however it is exported, and ignores other files', () => {
    const imported = "import { requirePlatformAdmin } from '@/lib/auth/platform-admin'\n"
    const fixture = new Map([
      ['app/admin/page.tsx', page('requirePlatformAdmin')],
      [
        'app/admin/a/page.tsx',
        `${imported}async function Page() { await requirePlatformAdmin() }\nexport default Page`,
      ],
      ['app/admin/b/page.tsx', `${imported}export default async () => { await requirePlatformAdmin() }`],
      ['app/admin/c/page.tsx', `${imported}export default async function () { await requirePlatformAdmin() }`],
      ['app/admin/mfa/page.tsx', page('requirePlatformAdminEnrolment')],
      ['app/admin/layout.tsx', 'export default function Layout() { return null }'],
      ['app/(dashboard)/page.tsx', 'export default function Page() { return null }'],
    ])

    expect(unchecked(fixture)).toEqual([])
  })

  it('fails an unchecked admin page under route groups', () => {
    const fixture = new Map([
      ['app/(x)/admin/page.tsx', 'export default function Page() { return null }'],
      ['app/(x)/(y)/admin/a/page.tsx', page('requirePlatformAdmin', '')],
      ['app/(x)/admin/mfa/page.tsx', page(ENROLMENT)],
    ])
    const ignored = new Map([
      ['app/(x)/admin/b/page.tsx', page('requirePlatformAdmin')],
      ['app/(dashboard)/administrators/page.tsx', 'export default function Page() {}'],
    ])

    expect(unchecked(new Map([...fixture, ...ignored]))).toEqual([...fixture.keys()])
  })

  it('fails a parallel default file that does not call the check', () => {
    const fixture = new Map([
      ['app/admin/default.tsx', 'export default function Default() { return null }'],
      ['app/admin/@modal/default.js', 'export default function Default() { return null }'],
      ['app/(x)/admin/@a/b/default.tsx', page('requirePlatformAdmin', '')],
      ['app/admin/mfa/default.tsx', page(ENROLMENT)],
    ])
    const ignored = new Map([
      ['app/admin/@ok/default.tsx', page('requirePlatformAdmin')],
      ['app/(dashboard)/default.tsx', 'export default function Default() {}'],
    ])

    expect(unchecked(new Map([...fixture, ...ignored]))).toEqual([...fixture.keys()])
  })

  it('fails any route file under app/admin, checked or not', () => {
    const checked = `import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
      export async function GET() { await requirePlatformAdmin() }`
    const fixture = new Map([
      ['app/admin/route.ts', checked],
      ['app/admin/a/[id]/route.js', checked],
      ['app/(x)/admin/route.tsx', checked],
    ])
    const ignored = new Map([
      ['app/api/admin/a/route.ts', checked],
      ['app/admin/a/route-list.ts', checked],
    ])

    expect(adminRoutes(new Map([...fixture, ...ignored]))).toEqual([...fixture.keys()])
  })

  it('fails a server action that does not call the check', () => {
    const imported = "import { requirePlatformAdmin } from '@/lib/auth/platform-admin'\n"
    const checked = 'export async function a() { await requirePlatformAdmin() }'
    const fixture = new Map([
      ['app/admin/a.ts', "'use server'\nexport async function a() {}"],
      ['app/admin/b.ts', `'use server'\n${imported}${checked}\nexport const b = async () => {}`],
      ['app/admin/c.ts', "'use server'\nexport { a } from './a'"],
      [
        'app/admin/mfa/actions.ts',
        `"use server"
         import { ${ENROLMENT} } from '@/lib/auth/platform-admin'
         export async function a() { await ${ENROLMENT}() }`,
      ],
      [
        'app/admin/d/page.tsx',
        `${imported}export default async function Page() {
           await requirePlatformAdmin()
           async function save() { 'use server' }
           return <form action={save} />
         }`,
      ],
      ['app/(x)/admin/e.tsx', "export const save = async () => { 'use server' }"],
    ])
    const ignored = new Map([
      ['app/admin/ok.ts', `'use server'\n${imported}${checked}`],
      [
        'app/admin/ok/page.tsx',
        `${imported}export default async function Page() {
           await requirePlatformAdmin()
           const save = async () => { 'use server'; await requirePlatformAdmin() }
           return <form action={save} />
         }`,
      ],
      ['app/admin/plain.ts', "// 'use server'\nexport async function a() {}"],
      ['app/(dashboard)/actions.ts', "'use server'\nexport async function a() {}"],
    ])

    expect(uncheckedActions(new Map([...fixture, ...ignored]))).toEqual([...fixture.keys()])
  })

  it('fails the enrolment check anywhere but the two-factor page', () => {
    const fixture = new Map([
      ['app/admin/mfa/page.tsx', page(ENROLMENT)],
      ['app/admin/mfa/actions.ts', page(ENROLMENT)],
      ['lib/auth/platform-admin.ts', `export async function ${ENROLMENT}() {}`],
      ['app/admin/page.tsx', page(ENROLMENT)],
      ['app/api/admin/x/route.ts', `import { ${ENROLMENT} as check } from '@/lib/auth/platform-admin'`],
      ['lib/admin/x.ts', `import * as a from '@/lib/auth/platform-admin'\nawait a.${ENROLMENT}()`],
    ])

    expect(enrolmentElsewhere(fixture)).toEqual([
      'app/admin/page.tsx',
      'app/api/admin/x/route.ts',
      'lib/admin/x.ts',
    ])
  })

  describe('the source tree', () => {
    let files: Map<string, string>

    beforeAll(() => {
      files = sourceFiles()
    }, TREE_TIMEOUT)

    // There may be no admin page yet, so show that the reader sees src/app.
    it('reads the pages under src/app', () => {
      expect(files.has('app/layout.tsx')).toBe(true)
    })

    it('has no admin page without its check', () => {
      expect(unchecked(files)).toEqual([])
    }, TREE_TIMEOUT)

    it('has no route file under app/admin', () => {
      expect(adminRoutes(files)).toEqual([])
    })

    it('has no server action without its check', () => {
      expect(uncheckedActions(files)).toEqual([])
    }, TREE_TIMEOUT)

    it('has no use of the enrolment check outside the two-factor page', () => {
      expect(enrolmentElsewhere(files)).toEqual([])
    })
  })
})
