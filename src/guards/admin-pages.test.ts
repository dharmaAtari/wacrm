import { beforeAll, describe, expect, it } from 'vitest'
import { TREE_TIMEOUT, methodCalls, sourceFiles } from './route-methods'

// Every admin page checks for a platform admin itself (phase 3, task 4): the
// proxy is not the only line, and a layout does not run again on every
// navigation. Only the two-factor page may use the enrolment check, which does
// not ask for two-factor.
//
// What this does NOT show: the same limits as route-auth.test.ts (a caught
// refusal passes, so does a call in a branch that never runs), and nothing
// about layouts, server actions or route files under src/app/admin/.

const PAGE = /^app\/admin\/(.*\/)?page\.[cm]?[jt]sx?$/
const MFA = 'app/admin/mfa/'
const ENROLMENT = 'requirePlatformAdminEnrolment'
/** Where the enrolment check is written and where its name is listed. */
const DEFINES = ['lib/auth/platform-admin.ts', 'guards/route-methods.ts']

/** Admin pages whose default export does not make the check it must. */
function unchecked(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path]) => PAGE.test(path))
    .filter(([path, source]) => {
      const calls = methodCalls(path, source, /^default$/)
      return ![...calls.values()].every(
        ({ checks }) =>
          checks.has('requirePlatformAdmin') ||
          (path.startsWith(MFA) && checks.has(ENROLMENT)),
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

    it('has no use of the enrolment check outside the two-factor page', () => {
      expect(enrolmentElsewhere(files)).toEqual([])
    })
  })
})
