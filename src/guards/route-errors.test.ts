import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// Error text stays out of responses, stored logs and server logs
// (AGENTS.md, hard rule 7).
//
// A database error is one bound from the `error` property of a result
// (`const { error: insertError } = ...`), read as `result.error`, or typed
// `PostgrestError`. A caught error is a `catch` variable, a `.catch`
// parameter, or a parameter typed `unknown` or `Error` with an error's name.
//
// 1. Routes and HELPERS must not use the text of either (`.message`,
//    `.details`, `String(x)`, `${x}`) outside a log, nor put the value in a
//    response. An `instanceof` check for a class other than `Error` allows it.
// 2. No log takes a whole database error or its `.details`: rows, which hold
//    message text, end up there.
// 3. Code that holds a token or key must not log a caught error: `fetch`
//    quotes a malformed header, secret included. Use `errorForLog`.
//
// What this does NOT show:
// - anything about helpers other than the ones listed;
// - an error copied to another variable before it is used.

const SRC = fileURLToPath(new URL('..', import.meta.url))

/** Helpers whose errors or return values are sent back or stored. */
const HELPERS = [
  'lib/admin/organization-detail.ts',
  'lib/admin/organizations.ts',
  'lib/admin/platform.ts',
  'lib/admin/route-errors.ts',
  'lib/automations/engine.ts',
  'lib/automations/steps-tree.ts',
  'lib/contacts/tag-write.ts',
  'lib/flows/engine.ts',
  'lib/whatsapp/broadcast-core.ts',
  'lib/whatsapp/conversation-scope.ts',
  'lib/whatsapp/engine-send.ts',
  'lib/whatsapp/meta-error-explain.ts',
  'lib/whatsapp/send-message.ts',
]

/** Code that holds a WhatsApp token or an AI key, or logs what such code throws. */
const SECRET_HOLDERS =
  /^(app\/api\/(ai|automations|flows|v1|whatsapp)\/|lib\/(ai|automations|flows|whatsapp)\/|lib\/auth\/account\.ts|lib\/api\/v1\/(respond|contacts)\.ts|lib\/webhooks\/deliver\.ts)/

/** Uses that are allowed, and why. */
const ALLOWED: Record<string, string> = {
  'app/api/account/leave/route.ts: error.message':
    'SQLSTATE 42501: the refusal our migration raises for the user.',
  'app/api/account/members/[userId]/route.ts: err.message':
    'SQLSTATE 42501 and 22023: refusals our migrations raise for the user.',
  'app/api/account/transfer-ownership/route.ts: err.message':
    'SQLSTATE 42501 and 22023: refusals our migrations raise for the user.',
  'app/api/invitations/[token]/redeem/route.ts: err.message':
    'SQLSTATE 42501, 22023, 23505: refusals our migrations raise for the user.',
  'app/api/quick-replies/route.ts: result.error':
    "Our validator's own text for the user, not an error object.",
  'app/api/quick-replies/[id]/route.ts: patch.error':
    "Our validator's own text for the user, not an error object.",
  'lib/whatsapp/meta-error-explain.ts: err.message':
    "Read only after isMetaErrorLike: Meta's envelope.",
  'lib/whatsapp/meta-error-explain.ts: err.details':
    "Read only after isMetaErrorLike: Meta's envelope.",
  'app/api/whatsapp/templates/sync/route.ts: body.error.message':
    "Meta's answer, not the database's.",
}

const RESPONSES = /^(NextResponse\.json|Response\.json|fail)$/

function declaredName(node: ts.Node, name: string): ts.Node | undefined {
  if (
    (ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node)) &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text === name ? node : undefined
  }
  // Names inside a pattern or a declaration list, but not in a nested scope.
  if (ts.isBlock(node) || ts.isFunctionLike(node)) return undefined
  return ts.forEachChild(node, (child) => declaredName(child, name))
}

/** The nearest declaration of the name used by `use`. */
function declarationOf(use: ts.Identifier): ts.Node | undefined {
  for (let at: ts.Node | undefined = use.parent; at; at = at.parent) {
    let found: ts.Node | undefined
    if (ts.isBlock(at) || ts.isSourceFile(at)) {
      for (const statement of at.statements) {
        if (!ts.isVariableStatement(statement)) continue
        found ??= declaredName(statement.declarationList, use.text)
      }
    } else if (ts.isFunctionLike(at)) {
      for (const parameter of at.parameters) {
        found ??= declaredName(parameter, use.text)
      }
    } else if (ts.isCatchClause(at) && at.variableDeclaration) {
      found = declaredName(at.variableDeclaration, use.text)
    } else if (ts.isForOfStatement(at) || ts.isForStatement(at)) {
      if (at.initializer) found = declaredName(at.initializer, use.text)
    }
    if (found) return found
  }
  return undefined
}

function isDatabaseError(node: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'error'
  if (!ts.isIdentifier(node)) return false
  const declaration = declarationOf(node)
  if (!declaration) return false
  if (ts.isBindingElement(declaration)) {
    const property = declaration.propertyName ?? declaration.name
    return ts.isIdentifier(property) && property.text === 'error'
  }
  return (
    ts.isParameter(declaration) &&
    declaration.type?.getText() === 'PostgrestError'
  )
}

const ERROR_NAME = /^(e|err|error|[a-zA-Z]*(Err|Error))$/

function isCaughtError(node: ts.Expression): boolean {
  if (!ts.isIdentifier(node)) return false
  const declaration = declarationOf(node)
  if (!declaration) return false
  if (ts.isCatchClause(declaration.parent)) return true
  if (!ts.isParameter(declaration)) return false
  const owner = declaration.parent.parent
  if (
    ts.isCallExpression(owner) &&
    /\.catch$/.test(owner.expression.getText())
  ) {
    return true
  }
  const type = declaration.type?.getText()
  return ERROR_NAME.test(node.text) && (type === 'unknown' || type === 'Error')
}

const isError = (node: ts.Expression) =>
  isDatabaseError(node) || isCaughtError(node)

/** Inside a branch taken only for an error class of our own, or Meta's. */
function isNarrowed(node: ts.Node, name: string): boolean {
  const check = new RegExp(
    `\\b${name.replaceAll('.', '\\.')} instanceof (?!Error\\b)\\w+`
  )
  for (let at = node; at.parent; at = at.parent) {
    const parent = at.parent
    if (
      ts.isIfStatement(parent) &&
      at === parent.thenStatement &&
      check.test(parent.expression.getText())
    ) {
      return true
    }
    if (
      ts.isConditionalExpression(parent) &&
      at === parent.whenTrue &&
      check.test(parent.condition.getText())
    ) {
      return true
    }
  }
  return false
}

function ancestorCall(node: ts.Node, callee: RegExp): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && callee.test(at.expression.getText())) {
      return true
    }
  }
  return false
}

/** The error whose text `node` reads, if it reads one. */
function textReadFrom(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isPropertyAccessExpression(node) &&
    (node.name.text === 'message' || node.name.text === 'details')
  ) {
    return node.expression
  }
  if (
    ts.isCallExpression(node) &&
    node.expression.getText() === 'String' &&
    node.arguments.length === 1
  ) {
    return node.arguments[0]
  }
  if (ts.isTemplateSpan(node)) return node.expression
  return undefined
}

/** The value `node` hands over whole, as an argument or a property. */
function handedOver(node: ts.Node): ts.Expression | undefined {
  if (ts.isShorthandPropertyAssignment(node)) return node.name
  if (ts.isPropertyAssignment(node)) return node.initializer
  if (
    node.parent &&
    ts.isCallExpression(node.parent) &&
    node.parent.arguments.includes(node as ts.Expression)
  ) {
    return node as ts.Expression
  }
  return undefined
}

// Parsed once: several tests read the same files.
const parsed = new Map<string, ts.SourceFile>()

function walk(source: string, visit: (node: ts.Node) => void) {
  const file =
    parsed.get(source) ??
    ts.createSourceFile('file.ts', source, ts.ScriptTarget.Latest, true)
  parsed.set(source, file)
  const each = (node: ts.Node) => {
    visit(node)
    ts.forEachChild(node, each)
  }
  each(file)
}

const shown = (node: ts.Node) => node.getText().replaceAll('?', '')

/** Error text on its way to a response or a stored row. */
function leaks(source: string): string[] {
  const found: string[] = []
  walk(source, (node) => {
    if (ancestorCall(node, /^console\./)) return
    // These two choose what of an error may be said.
    if (ancestorCall(node, /^(publicErrorText|errorForLog)$/)) return
    const read = textReadFrom(node)
    if (read && isError(read) && !isNarrowed(node, shown(read))) {
      found.push(ts.isTemplateSpan(node) ? `\${${shown(read)}}` : shown(node))
    }
    const whole = handedOver(node)
    if (
      whole &&
      ancestorCall(whole, RESPONSES) &&
      isError(whole) &&
      !isNarrowed(node, shown(whole))
    ) {
      found.push(shown(whole))
    }
  })
  return found
}

/** A log that would hold a row of the database. */
function rowLogs(source: string): string[] {
  const found: string[] = []
  walk(source, (node) => {
    if (!ancestorCall(node, /^console\./)) return
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'details' &&
      isDatabaseError(node.expression)
    ) {
      found.push(shown(node))
    }
    const whole = handedOver(node)
    if (whole && isDatabaseError(whole)) found.push(shown(whole))
  })
  return found
}

/** A log that would hold whatever a caught error quotes. */
function caughtLogs(source: string): string[] {
  const found: string[] = []
  walk(source, (node) => {
    if (!ancestorCall(node, /^console\./)) return
    const read = textReadFrom(node)
    if (read && isCaughtError(read) && !isNarrowed(node, shown(read))) {
      found.push(shown(node))
    }
    const whole = handedOver(node)
    if (
      whole &&
      isCaughtError(whole) &&
      !ancestorCall(whole, /^errorForLog$/) &&
      !isNarrowed(node, shown(whole))
    ) {
      found.push(shown(whole))
    }
  })
  return found
}

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter(
      (file) => /\.tsx?$/.test(file) && !/\.test(-helper)?\.tsx?$/.test(file)
    )
}

function scannedFiles(): string[] {
  const routes = sourceFiles().filter(
    (file) => file.startsWith('app/api/') && file.endsWith('/route.ts')
  )
  return [...routes, ...HELPERS]
}

function uses(files: string[], find: (source: string) => string[]): string[] {
  return files.flatMap((file) =>
    find(readFileSync(join(SRC, file), 'utf8')).map((use) => `${file}: ${use}`)
  )
}

describe('error text stays out of responses, stored logs and server logs', () => {
  const sent = uses(scannedFiles(), leaks)

  it('finds none in the routes and their helpers', () => {
    expect(scannedFiles().length).toBeGreaterThan(60)
    expect(sent.filter((use) => !(use in ALLOWED))).toEqual([])
  })

  it('has no allowance that nothing needs', () => {
    expect(Object.keys(ALLOWED).filter((use) => !sent.includes(use))).toEqual([])
  })

  it('logs no database row on the server', () => {
    const files = sourceFiles().filter((file) => /^(app\/api|lib)\//.test(file))

    expect(uses(files, rowLogs)).toEqual([])
  }, 30_000)

  it('logs no caught error where a token or key is in play', () => {
    const files = sourceFiles().filter((file) => SECRET_HOLDERS.test(file))

    expect(files.length).toBeGreaterThan(60)
    expect(uses(files, caughtLogs)).toEqual([])
  }, 30_000)

  const fromQuery = (use: string) =>
    `async function f() { const { error } = await q()
     ${use} }`
  const fromCatch = (use: string) =>
    `async function f() { try { await q() } catch (error) { ${use} } }`

  it.each([
    ['the message in a body', fromQuery('return NextResponse.json({ error: error.message })')],
    [
      'a renamed error inside a translated message',
      `async function f() { const { error: saveErr } = await q()
       return NextResponse.json({ error: t('k', { message: saveErr.message }) }) }`,
    ],
    [
      'the message kept for later',
      `async function f() { const [{ error: e }] = await all()
       errors.push({ message: e?.message }) }`,
    ],
    ['the whole error in a body', fromQuery('return NextResponse.json({ error })')],
    ['the error as the body', fromQuery('return NextResponse.json(error)')],
    [
      'a result read as result.error',
      `async function f() { const result = await q()
       throw new Error(result.error.message) }`,
    ],
    [
      'result.error in a body',
      `async function f() { const result = await q()
       return NextResponse.json({ error: result.error }) }`,
    ],
    ['String(error)', fromQuery('return fail(String(error))')],
    ['an error in a template', fromQuery('return fail(`failed: ${error}`)')],
    ['the details', fromQuery('return fail(error.details)')],
    ['a caught message', fromCatch('return fail(error.message)')],
    [
      'a caught message behind instanceof Error',
      fromCatch("return fail(error instanceof Error ? error.message : 'x')"),
    ],
  ])('catches %s', (_, source) => {
    expect(leaks(source)).not.toEqual([])
  })

  it.each([
    ['a whole database error', fromQuery("console.error('x', error)")],
    ['one inside an object', fromQuery("console.error('x', { error })")],
    ['its details', fromQuery("console.error('x', error.details)")],
  ])('catches a log of %s', (_, source) => {
    expect(rowLogs(source)).not.toEqual([])
  })

  it.each([
    ['a whole caught error', fromCatch("console.error('x', error)")],
    ['a caught message', fromCatch("console.error('x', error.message)")],
    [
      'one from .catch',
      "q().catch((err) => console.error('x', err))",
    ],
  ])('catches a log of %s', (_, source) => {
    expect(caughtLogs(source)).not.toEqual([])
  })

  it('lets through a log code, a safe log and a narrowed message', () => {
    const source = `async function f() {
      try { const { error } = await q(); console.error('x', error.code) }
      catch (error) {
        console.error('x', errorForLog(error))
        if (error instanceof AiError) return fail(error.message)
      }
    }`

    expect([...leaks(source), ...rowLogs(source), ...caughtLogs(source)]).toEqual([])
  })
})
