import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// A database error never reaches a response (AGENTS.md, hard rule 7).
//
// An error counts as the database's when it is bound from the `error` property
// of a result (`const { error: insertError } = ...`), read as `result.error`,
// or is a parameter typed `PostgrestError`. Its `.message` may only be logged,
// and the error itself may not be part of a response.
//
// What this does NOT show:
// - that an unknown error caught by a route stays out of the response;
// - anything about helpers other than the ones listed in HELPERS;
// - an error copied to another variable before it is used.

const SRC = fileURLToPath(new URL('..', import.meta.url))

/** Helpers whose errors or return values a route sends back. */
const HELPERS = [
  'lib/automations/steps-tree.ts',
  'lib/contacts/tag-write.ts',
  'lib/whatsapp/send-message.ts',
]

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

function ancestorCall(node: ts.Node, callee: RegExp): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && callee.test(at.expression.getText())) {
      return true
    }
  }
  return false
}

function leaks(source: string): string[] {
  const file = ts.createSourceFile('file.ts', source, ts.ScriptTarget.Latest, true)
  const found: string[] = []

  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'message' &&
      isDatabaseError(node.expression) &&
      !ancestorCall(node, /^console\./)
    ) {
      found.push(node.getText().replaceAll('?', ''))
    }
    const whole = ts.isShorthandPropertyAssignment(node)
      ? node.name
      : ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer)
        ? node.initializer
        : undefined
    if (whole && ancestorCall(node, RESPONSES) && isDatabaseError(whole)) {
      found.push(whole.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function scannedFiles(): string[] {
  const routes = readdirSync(join(SRC, 'app/api'), {
    recursive: true,
    encoding: 'utf8',
  })
    .map((file) => `app/api/${file.replaceAll('\\', '/')}`)
    .filter((file) => file.endsWith('/route.ts'))
  return [...routes, ...HELPERS]
}

describe('database errors stay out of responses', () => {
  const uses = scannedFiles().flatMap((file) =>
    leaks(readFileSync(join(SRC, file), 'utf8')).map((use) => `${file}: ${use}`)
  )

  it('finds none in the routes and their helpers', () => {
    expect(scannedFiles().length).toBeGreaterThan(60)
    expect(uses.filter((use) => !(use in ALLOWED))).toEqual([])
  })

  it('has no allowance that nothing needs', () => {
    expect(Object.keys(ALLOWED).filter((use) => !uses.includes(use))).toEqual([])
  })

  it.each([
    [
      'the message in a body',
      `async function f() { const { error } = await q()
       return NextResponse.json({ error: error.message }) }`,
    ],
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
    [
      'the whole error',
      `async function f() { const { error } = await q()
       return NextResponse.json({ error }) }`,
    ],
    [
      'a result read as result.error',
      `async function f() { const result = await q()
       throw new Error(result.error.message) }`,
    ],
  ])('catches %s', (_, source) => {
    expect(leaks(source)).not.toEqual([])
  })

  it('lets a log and a caught error of the same name pass', () => {
    const source = `async function f() {
      try { const { error } = await q(); console.error('x', error.message) }
      catch (error) { return NextResponse.json({ error: error.message }) }
    }`

    expect(leaks(source)).toEqual([])
  })
})
