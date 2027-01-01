// Reads route files for the guards in this folder: which checks each exported
// method calls. A check counts when the name is imported from its real module,
// is not declared again in the file, and the call is awaited or returned; see
// route-auth.test.ts for what this does not show.

import { readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/** Calls that count as checking the caller, and where each one comes from. */
export const CHECKS = new Map([
  ['requireRole', '@/lib/auth/account'],
  ['requireWritable', '@/lib/auth/account'],
  ['getCurrentAccount', '@/lib/auth/account'],
  ['getCurrentAccountAnyState', '@/lib/auth/account'],
  ['requireRoleAnyState', '@/lib/auth/account'],
  ['requireApiKey', '@/lib/auth/api-context'],
  ['getSessionUser', '@/lib/auth/session-user'],
  ['requireTemplateAdmin', '@/lib/whatsapp/template-route-helpers'],
  ['requirePlatformAdmin', '@/lib/auth/platform-admin'],
  ['requirePlatformAdminEnrolment', '@/lib/auth/platform-admin'],
])

const API = fileURLToPath(new URL('../app/api/', import.meta.url))
const SRC = fileURLToPath(new URL('../', import.meta.url))
const METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/

// Reading and parsing every route can pass the 5 s default under load.
export const TREE_TIMEOUT = 30_000

/** Every route file under src/app/api/, keyed by its path from there. */
export function routeFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(API, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!isRoute(path)) continue
    files.set(path, readFileSync(join(API, path), 'utf8'))
  }
  return files
}

/** Every non-test source file under src/, keyed by its path from there. */
export function sourceFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!/\.[cm]?[jt]sx?$/.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path)) continue
    files.set(path, readFileSync(join(SRC, path), 'utf8'))
  }
  return files
}

export const isRoute = (path: string) => /(^|\/)route\.[cm]?[jt]sx?$/.test(path)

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

/** What one function calls: the trusted checks, and `auth.getUser`. */
export interface Calls {
  checks: Set<string>
  login: boolean
}

const noCalls = (): Calls => ({ checks: new Set(), login: false })

/** The checks a function makes, itself or through functions of this file. */
function callsOf(start: ts.Node, trusted: Set<string>): Calls {
  const result = noCalls()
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
        else if (trusted.has(callee.text)) result.checks.add(callee.text)
      } else if (callee.getText().endsWith('.auth.getUser')) {
        result.login = true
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

/** What each exported method of one file calls, by method name. */
export function methodCalls(
  path: string,
  source: string,
  names: RegExp = METHODS,
): Map<string, Calls> {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const trusted = trustedChecks(file)
  const locals = new Map<string, ts.Node>()
  // Exported name -> the name it has in this file, or null if it cannot be read.
  const exported = new Map<string, string | null>()

  for (const statement of file.statements) {
    const isExported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

    if (ts.isFunctionDeclaration(statement)) {
      // A default export is read under the name 'default', named or not.
      const isDefault = !!(ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Default)
      const name = statement.name?.text ?? 'default'
      locals.set(name, statement)
      if (isExported) exported.set(isDefault ? 'default' : name, name)
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const value = unwrap(statement.expression)
      if (ts.isIdentifier(value)) exported.set('default', value.text)
      else {
        locals.set('default', value)
        exported.set('default', 'default')
      }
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

  const calls = new Map(
    [...exported]
      .filter(([name]) => name === '*' || names.test(name))
      .map(([name, local]): [string, Calls] => {
        const node = local === null ? undefined : locals.get(local)
        return [name, node ? callsOf(node, trusted) : noCalls()]
      }),
  )
  // A route file with no method this can read is not a route that is fine.
  return calls.size > 0 ? calls : new Map([['*', noCalls()]])
}

/** Whether a file or a function body opens with the `'use server'` directive. */
function usesServer(statements: ts.NodeArray<ts.Statement>): boolean {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement)) return false
    if (!ts.isStringLiteral(statement.expression)) return false
    if (statement.expression.text === 'use server') return true
  }
  return false
}

/**
 * What each server action of one file calls: every export of a `'use server'`
 * file, and every function with that directive in its body.
 */
export function serverActionCalls(path: string, source: string): Calls[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const trusted = trustedChecks(file)
  const calls = usesServer(file.statements) ? [...methodCalls(path, source, /./).values()] : []

  const visit = (node: ts.Node) => {
    if (
      ts.isFunctionLike(node) &&
      'body' in node &&
      node.body &&
      ts.isBlock(node.body as ts.Node) &&
      usesServer((node.body as ts.Block).statements)
    ) {
      calls.push(callsOf(node, trusted))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return calls
}
