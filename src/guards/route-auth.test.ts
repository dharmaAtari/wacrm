import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

// Every API method must find out who is calling (AGENTS.md, hard rule 3).
// This reads the source: it shows that a check is called, not that its
// result is used correctly. Review still covers that.

/** Calls that count as checking the caller. */
const CHECKS = new Set([
  'requireRole',
  'requireApiKey',
  'getSessionUser',
  'getCurrentAccount',
  'requireTemplateAdmin',
])

/** Methods anyone may call without a session or API key, and why. */
const PUBLIC: Record<string, string> = {
  'whatsapp/webhook/route.ts GET':
    "Meta's subscription check: it must present a stored verify token.",
  'whatsapp/webhook/route.ts POST':
    'Meta delivers events here; the body signature is verified first.',
  'health/route.ts GET':
    'Uptime monitors; reports status and version, no business data.',
  'invitations/[token]/peek/route.ts GET':
    'The join page before sign-up; needs the invite token, rate limited.',
  'automations/cron/route.ts GET':
    'The scheduler; requires AUTOMATION_CRON_SECRET in x-cron-secret.',
  'flows/cron/route.ts GET':
    'The scheduler; requires AUTOMATION_CRON_SECRET in x-cron-secret.',
}

/**
 * Methods that call only `auth.getUser`. That proves a login, not an
 * account, so each one needs a reason why the account is still enforced.
 */
const LOGIN_ONLY: Record<string, string> = {
  'automations/route.ts GET':
    'Reads with the session client; row-level security limits it to the account.',
  'flows/route.ts GET':
    'Reads with the session client; row-level security limits it to the account.',
  'flows/[id]/route.ts GET':
    'Reads with the session client; row-level security limits it to the account.',
  'flows/[id]/runs/route.ts GET':
    'Reads with the session client; row-level security limits it to the account.',
  'flows/templates/route.ts GET':
    'Returns the built-in template gallery, the same for every account.',
  'invitations/[token]/redeem/route.ts POST':
    'The caller is joining an account; redeem_invitation checks auth.uid() and the token.',
}

const API = fileURLToPath(new URL('../app/api/', import.meta.url))
const METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/

// Reading and parsing every route can pass the 5 s default under load.
const TREE_TIMEOUT = 30_000

/** Every route file under src/app/api/, keyed by its path from there. */
function routeFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(API, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!/(^|\/)route\.tsx?$/.test(path)) continue
    files.set(path, readFileSync(join(API, path), 'utf8'))
  }
  return files
}

type Check = 'account' | 'login' | 'none'

/** What each exported method of one route file checks, by method name. */
function methodChecks(path: string, source: string): Map<string, Check> {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const locals = new Map<string, ts.Node>()
  // Exported name -> the name it has in this file, or null if it cannot be read.
  const exported = new Map<string, string | null>()

  for (const statement of file.statements) {
    const isExported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

    if (ts.isFunctionDeclaration(statement) && statement.name) {
      const name = statement.name.text
      locals.set(name, statement)
      if (isExported) exported.set(name, name)
    } else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name)) {
          if (initializer) locals.set(name.text, initializer)
          if (isExported) exported.set(name.text, name.text)
        } else if (isExported) {
          for (const element of name.elements) {
            if (ts.isBindingElement(element)) exported.set(element.name.getText(), null)
          }
        }
      }
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const { exportClause, moduleSpecifier } = statement
      if (!exportClause) exported.set('*', null)
      else if (ts.isNamedExports(exportClause)) {
        for (const { name, propertyName } of exportClause.elements) {
          exported.set(name.text, moduleSpecifier ? null : (propertyName ?? name).text)
        }
      }
    }
  }

  /** Every call made by a node, and by the functions of this file it calls. */
  const checkOf = (start: ts.Node): Check => {
    let result: Check = 'none'
    const seen = new Set([start])
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression
        if (ts.isIdentifier(callee)) {
          const local = locals.get(callee.text)
          if (local) seen.add(local)
          else if (CHECKS.has(callee.text)) result = 'account'
        } else if (result === 'none' && callee.getText().endsWith('.auth.getUser')) {
          result = 'login'
        }
      }
      ts.forEachChild(node, visit)
    }
    // A Set also yields what is added while it is being walked.
    for (const node of seen) visit(node)
    return result
  }

  return new Map(
    [...exported]
      .filter(([name]) => name === '*' || METHODS.test(name))
      .map(([name, local]) => {
        const node = local === null ? undefined : locals.get(local)
        return [name, node ? checkOf(node) : 'none']
      }),
  )
}

function problems(
  files: Map<string, string>,
  open: Record<string, string>,
  loginOnly: Record<string, string>,
) {
  const checks = new Map<string, Check>()
  for (const [path, source] of files) {
    for (const [method, check] of methodChecks(path, source)) {
      checks.set(`${path} ${method}`, check)
    }
  }
  return {
    unlisted: [...checks]
      .filter(([key, check]) => check !== 'account' && !(key in open) && !(key in loginOnly))
      .map(([key, check]) => `${key}: ${check}`),
    stale: [
      ...Object.keys(open).filter((key) => checks.get(key) !== 'none'),
      ...Object.keys(loginOnly).filter((key) => checks.get(key) !== 'login'),
    ],
  }
}

const check = (source: string) => Object.fromEntries(methodChecks('route.ts', source))

describe('route-auth guard', () => {
  it('counts a call to each of the checks', () => {
    for (const name of CHECKS) {
      expect(check(`export async function GET() { await ${name}() }`)).toEqual({ GET: 'account' })
    }
  })

  it('does not count an import, a mention or a method of the same name', () => {
    const source = `
      import { requireRole } from '@/lib/auth/account'
      export async function GET() { return 'requireRole()' }
      export async function POST() { /* requireRole('admin') */ return requireRole }
      export async function PUT() { await other.requireRole('admin') }
    `

    expect(check(source)).toEqual({ GET: 'none', POST: 'none', PUT: 'none' })
  })

  it('judges each method by itself', () => {
    const source = `
      export async function GET() { return 1 }
      export async function POST() { await requireRole('agent') }
    `

    expect(check(source)).toEqual({ GET: 'none', POST: 'account' })
  })

  it('follows functions in the same file, and only those that are called', () => {
    const source = `
      async function guard() { return helper() }
      const helper = async () => requireRole('agent')
      function loop() { loop() }
      export async function GET() { await guard() }
      export const POST = async () => { await helper() }
      export async function PUT() { loop() }
    `

    expect(check(source)).toEqual({ GET: 'account', POST: 'account', PUT: 'none' })
  })

  it('does not trust a local function that only has the name of a check', () => {
    const source = `
      function requireRole() {}
      export async function GET() { requireRole() }
    `

    expect(check(source)).toEqual({ GET: 'none' })
  })

  it('tells a login apart from an account check', () => {
    const source = `
      export async function GET() { await supabase.auth.getUser() }
      export async function POST() { await supabase.auth.getUser(); await requireRole('agent') }
      export async function PUT() { await admin.getUser() }
    `

    expect(check(source)).toEqual({ GET: 'login', POST: 'account', PUT: 'none' })
  })

  it('sees every form of export, and passes none it cannot read', () => {
    const source = `
      async function handler() { await requireRole('agent') }
      export { handler as GET, other as POST }
      export { PUT } from './elsewhere'
      export const PATCH = withSomething(options)
      export const { DELETE } = handlers
      export * from './more'
    `

    expect(check(source)).toEqual({
      GET: 'account',
      POST: 'none',
      PUT: 'none',
      PATCH: 'none',
      DELETE: 'none',
      '*': 'none',
    })
  })

  it('reports an unlisted method, including a login-only one', () => {
    const fixture = new Map([
      ['a/route.ts', 'export async function GET() {}'],
      ['b/route.ts', 'export async function GET() { await supabase.auth.getUser() }'],
    ])

    expect(problems(fixture, {}, {}).unlisted).toEqual([
      'a/route.ts GET: none',
      'b/route.ts GET: login',
    ])
  })

  it('reports an entry that is gone, now checked, or on the wrong list', () => {
    const fixture = new Map([
      [
        'a/route.ts',
        `export async function GET() {}
         export async function POST() { await requireRole('agent') }
         export async function PUT() { await supabase.auth.getUser() }`,
      ],
    ])

    expect(
      problems(
        fixture,
        { 'a/route.ts GET': 'ok', 'a/route.ts POST': 'now checked', 'a/route.ts PUT': 'wrong list' },
        { 'a/route.ts GET': 'wrong list', 'gone/route.ts GET': 'deleted' },
      ).stale,
    ).toEqual(['a/route.ts POST', 'a/route.ts PUT', 'a/route.ts GET', 'gone/route.ts GET'])
  })

  describe('the API routes', () => {
    let files: Map<string, string>
    let found: ReturnType<typeof problems>

    beforeAll(() => {
      files = routeFiles()
      found = problems(files, PUBLIC, LOGIN_ONLY)
    }, TREE_TIMEOUT)

    it('has at least 30 files to check', () => {
      expect(files.size).toBeGreaterThanOrEqual(30)
    })

    it('has no method that skips the check without being listed', () => {
      expect(found.unlisted.sort()).toEqual([])
    })

    it('has no stale entry on either list', () => {
      expect(found.stale).toEqual([])
    })
  })
})
