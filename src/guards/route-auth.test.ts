import { readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

// Every API method must find out who is calling (AGENTS.md, hard rule 3).
//
// A check counts when the name is imported from its real module, is not
// declared again in the file as a variable, parameter, function or class, and
// the call is awaited or returned. Inside a callback, the call that receives
// the callback must be awaited or returned too.
//
// What this does NOT show:
// - that the result is honoured: a caught error, or a `{ ok: false }` that
//   nobody reads, passes;
// - that the check is reached: a call in a branch that never runs passes, as
//   does one in a callback that the awaited call never invokes;
// - that the role or scope asked for is the right one;
// - that the account is used. `getSessionUser` proves only a login, and
//   `requireApiKey` hands out a service-role client, so whether the v1
//   routes filter by `account_id` is NOT checked here or by the
//   service-role guard;
// - anything outside the route files of src/app/api/ (src/app/auth/callback,
//   server actions, pages).
//
// Ways to fool it that it does not look for:
// - a helper that is reassigned after it is declared;
// - an enum with a check's name;
// - a variable holding a check's result, later called.

/** Calls that count as checking the caller, and where each one comes from. */
const CHECKS = new Map([
  ['requireRole', '@/lib/auth/account'],
  ['requireWritable', '@/lib/auth/account'],
  ['getCurrentAccount', '@/lib/auth/account'],
  ['getCurrentAccountAnyState', '@/lib/auth/account'],
  ['requireApiKey', '@/lib/auth/api-context'],
  ['getSessionUser', '@/lib/auth/session-user'],
  ['requireTemplateAdmin', '@/lib/whatsapp/template-route-helpers'],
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
    if (!isRoute(path)) continue
    files.set(path, readFileSync(join(API, path), 'utf8'))
  }
  return files
}

const isRoute = (path: string) => /(^|\/)route\.[cm]?[jt]sx?$/.test(path)

type Check = 'account' | 'login' | 'none'

/** An `@/` path written any way, as the one way it is written above. */
function normalise(name: string): string {
  if (!name.startsWith('@/')) return name
  const path = posix.normalize(name.slice(2).replace(/^\/+/, ''))
  return `@/${path.replace(/\.[cm]?[jt]sx?$/, '')}`
}

/** The checks this file may call by name. */
function trustedChecks(file: ts.SourceFile): Set<string> {
  const trusted = new Set<string>()
  const declared = new Set<string>()

  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    const from = normalise((statement.moduleSpecifier as ts.StringLiteral).text)
    for (const { name, propertyName, isTypeOnly } of bindings.elements) {
      if (!isTypeOnly && !propertyName && CHECKS.get(name.text) === from) trusted.add(name.text)
    }
  }

  const visit = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      declared.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)

  return new Set([...trusted].filter((name) => !declared.has(name)))
}

/** Brackets and type assertions, which do not change what a value is. */
function isWrapper(node: ts.Node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
}

function outermost(node: ts.Node): ts.Node {
  while (isWrapper(node.parent)) node = node.parent
  return node
}

function unwrap(node: ts.Node): ts.Node {
  while (isWrapper(node)) node = (node as ts.ParenthesizedExpression).expression
  return node
}

/** Whether a call's result is awaited or returned, not dropped. */
function isConsumed(call: ts.Node): boolean {
  const value = outermost(call)
  const { parent } = value
  return (
    ts.isAwaitExpression(parent) ||
    ts.isReturnStatement(parent) ||
    (ts.isArrowFunction(parent) && parent.body === value)
  )
}

/**
 * A function written where it is run: an IIFE, or a callback handed to a
 * call, when that call is itself awaited or returned.
 */
function isRunInPlace(fn: ts.Node): boolean {
  const { parent } = outermost(fn)
  return (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && isConsumed(parent)
}

/** Whether a declared name, plain or destructured, includes `name`. */
function binds(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name
  return binding.elements.some((e) => ts.isBindingElement(e) && binds(e.name, name))
}

/** The function or value that `name` means where it is used. */
function lookUp(name: string, from: ts.Node): ts.Node | undefined {
  const bindsIn = (list: ts.Node | undefined) =>
    !!list &&
    ts.isVariableDeclarationList(list) &&
    list.declarations.some((d) => binds(d.name, name))

  for (let scope = from.parent; scope; scope = scope.parent) {
    // A name bound here to something unreadable hides any helper further out.
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => binds(p.name, name))) {
      return undefined
    }
    if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
      if (bindsIn(scope.initializer)) return undefined
    }
    if (ts.isCatchClause(scope) && scope.variableDeclaration) {
      if (binds(scope.variableDeclaration.name, name)) return undefined
    }
    if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isCaseOrDefaultClause(scope)) {
      for (const statement of scope.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement
        if (!ts.isVariableStatement(statement)) continue
        for (const declaration of statement.declarationList.declarations) {
          if (!binds(declaration.name, name)) continue
          if (!ts.isIdentifier(declaration.name)) return undefined
          return declaration.initializer && unwrap(declaration.initializer)
        }
      }
    }
  }
  return undefined
}

/** What each exported method of one route file checks, by method name. */
function methodChecks(path: string, source: string): Map<string, Check> {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const trusted = trustedChecks(file)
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
          if (initializer) locals.set(name.text, unwrap(initializer))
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

  /** The checks a function makes, itself or through functions of this file. */
  const checkOf = (start: ts.Node): Check => {
    let result: Check = 'none'
    const seen = new Set([start])
    let root = start
    const visit = (node: ts.Node) => {
      // A nested function counts only if something runs it.
      if (node !== root && ts.isFunctionLike(node) && !isRunInPlace(node)) return
      if (ts.isCallExpression(node) && isConsumed(node)) {
        const callee = node.expression
        if (ts.isIdentifier(callee)) {
          const local = lookUp(callee.text, node)
          if (local) seen.add(local)
          else if (trusted.has(callee.text)) result = 'account'
        } else if (result === 'none' && callee.getText().endsWith('.auth.getUser')) {
          result = 'login'
        }
      }
      ts.forEachChild(node, visit)
    }
    // A Set also yields what is added while it is being walked.
    for (const node of seen) {
      root = node
      visit(node)
    }
    return result
  }

  const checks = new Map(
    [...exported]
      .filter(([name]) => name === '*' || METHODS.test(name))
      .map(([name, local]): [string, Check] => {
        const node = local === null ? undefined : locals.get(local)
        return [name, node ? checkOf(node) : 'none']
      }),
  )
  // A route file with no method this can read is not a route that is fine.
  return checks.size > 0 ? checks : new Map([['*', 'none']])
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

const IMPORTS = `
  import {
    requireRole,
    requireWritable,
    getCurrentAccount,
    getCurrentAccountAnyState,
  } from '@/lib/auth/account'
  import { requireApiKey } from '@/lib/auth/api-context'
  import { getSessionUser } from '@/lib/auth/session-user'
  import { requireTemplateAdmin } from '@/lib/whatsapp/template-route-helpers'
`

const checkAlone = (source: string) => Object.fromEntries(methodChecks('route.ts', source))
const check = (source: string) => checkAlone(IMPORTS + source)
const GET = (body: string) => `export async function GET() { ${body} }`

describe('route-auth guard', () => {
  it('counts a call to each of the checks', () => {
    for (const name of CHECKS.keys()) {
      expect(check(`export async function GET() { await ${name}() }`)).toEqual({ GET: 'account' })
    }
  })

  it('knows requireWritable and the any-state check', () => {
    expect(check(GET("await requireWritable('agent')"))).toEqual({ GET: 'account' })
    expect(check(GET('await getCurrentAccountAnyState()'))).toEqual({ GET: 'account' })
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

  it('counts a check only when imported from its real module', () => {
    for (const source of [
      GET('await requireRole()'),
      `import { requireRole } from './fake'\n${GET('await requireRole()')}`,
      `import { pass as requireRole } from '@/lib/auth/account'\n${GET('await requireRole()')}`,
      `import requireRole from '@/lib/auth/account'\n${GET('await requireRole()')}`,
      `import type { requireRole } from '@/lib/auth/account'\n${GET('await requireRole()')}`,
      `import { requireRole } from '@/lib/auth/api-context'\n${GET('await requireRole()')}`,
    ]) {
      expect(checkAlone(source), source).toEqual({ GET: 'none' })
    }
  })

  it('reads an @/ path by where it points', () => {
    const from = (module: string) =>
      checkAlone(`import { requireRole } from '${module}'\n${GET('await requireRole()')}`)

    expect(from('@/lib/./auth//account')).toEqual({ GET: 'account' })
    expect(from('@/lib/auth/account/../fake')).toEqual({ GET: 'none' })
  })

  it('refuses a check whose name is declared again in the file', () => {
    for (const body of [
      'const requireRole = async () => {}; await requireRole()',
      'const { requireRole } = fakes; await requireRole()',
      'async function requireRole() {}; await requireRole()',
      'await run(async (requireRole) => { await requireRole() })',
    ]) {
      expect(check(GET(body)), body).toEqual({ GET: 'none' })
    }
  })

  it('counts a nested function only when it is called', () => {
    for (const body of [
      'async function later() { await requireRole() }',
      'const later = async () => { await requireRole() }',
      'const later = async function () { await requireRole() }',
      'const later = { run: () => requireRole() }',
      'class Later { async run() { await requireRole() } }',
      '(async () => { await requireRole() })()',
    ]) {
      expect(check(GET(body)), body).toEqual({ GET: 'none' })
    }
    for (const body of [
      'async function guard() { await requireRole() }; await guard()',
      'const guard = async () => requireRole(); return guard()',
      'await withRetry(async () => { await requireRole() })',
      'await (async () => { await requireRole() })()',
    ]) {
      expect(check(GET(body)), body).toEqual({ GET: 'account' })
    }
  })

  it('follows the function that is in scope, not another of the same name', () => {
    const source = `
      export async function GET() {
        async function guard() { await requireRole() }
        await guard()
      }
      export async function POST() {
        async function guard() {}
        await guard()
      }
    `

    expect(check(source)).toEqual({ GET: 'account', POST: 'none' })
  })

  it('does not follow a helper whose name is bound to something else', () => {
    const helper = 'async function guard() { await requireRole() }\n'
    for (const body of [
      'const { guard } = fakes; await guard()',
      'const [guard] = fakes; await guard()',
      'await run(async ({ guard }) => { await guard() })',
      'await run(async ({ a: [guard] }) => { await guard() })',
      'for (const guard of fakes) { await guard() }',
      'for (const guard in fakes) await guard()',
      'for (let guard = fake; ; ) await guard()',
      'try {} catch (guard) { await guard() }',
    ]) {
      expect(check(helper + GET(body)), body).toEqual({ GET: 'none' })
    }
    expect(check(helper + GET('for (const other of fakes) await guard()'))).toEqual({
      GET: 'account',
    })
  })

  it('refuses a check whose result is dropped', () => {
    for (const body of [
      'requireRole()',
      'void requireRole()',
      'const pending = requireRole()',
      'requireRole().catch(() => null)',
      'await requireRole().catch(() => null)',
      'supabase.auth.getUser()',
      'const guard = async () => { await requireRole() }; guard()',
      'after(async () => { await requireRole() })',
      'run(async () => { await requireRole() })',
      'setTimeout(async () => { await requireRole() }, 0)',
      'const pending = run(async () => { await requireRole() })',
      'new Promise(async () => { await requireRole() })',
    ]) {
      expect(check(GET(body)), body).toEqual({ GET: 'none' })
    }
    for (const body of ['await requireRole()', 'return requireRole()', 'const x = (await requireRole())!']) {
      expect(check(GET(body)), body).toEqual({ GET: 'account' })
    }
  })

  it('reads route files in every extension, and refuses one with no readable method', () => {
    for (const extension of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
      expect(isRoute(`a/route.${extension}`), extension).toBe(true)
    }
    expect(checkAlone('exports.GET = async () => {}')).toEqual({ '*': 'none' })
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
        `${IMPORTS}
         export async function GET() {}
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
