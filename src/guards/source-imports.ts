// How the guard tests read src/: which files there are, and what each one
// loads at run time.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const SRC = fileURLToPath(new URL('../', import.meta.url))
// Reading and parsing all of src/ can pass the 5 s default under load.
export const TREE_TIMEOUT = 30_000

export const isSource = (path: string) =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.test\.[cm]?[jt]sx?$/.test(path)

/** Every non-test source file under src/, keyed by its path from src/. */
export function sourceFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!isSource(path)) continue
    files.set(path, readFileSync(join(SRC, path), 'utf8'))
  }
  return files
}

/** `require` or `module.require`, with or without brackets around it. */
function isRequire(callee: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression
  if (ts.isIdentifier(callee)) return callee.text === 'require'
  return ts.isPropertyAccessExpression(callee) && callee.getText() === 'module.require'
}

/** What a file loads at run time: the path argument of each load (not types). */
export function runtimeImports(path: string, source: string): ts.Node[] {
  const specifiers: ts.Node[] = []
  const visit = (node: ts.Node) => {
    let specifier: ts.Node | undefined
    if (ts.isExternalModuleReference(node)) {
      specifier = node.expression
    } else if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))
    ) {
      specifier = node.arguments[0]
    }
    if (specifier) specifiers.push(specifier)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true))
  return specifiers
}

/** The module a name points at, as a path from src/ without its extension. */
export function target(from: string, name: string): string | undefined {
  let path: string
  if (name.startsWith('@/')) path = resolve(SRC, name.slice(2).replace(/^\/+/, ''))
  else if (name.startsWith('.')) path = resolve(SRC, dirname(from), name)
  else return undefined
  return relative(SRC, path)
    .replaceAll('\\', '/')
    .replace(/\.[cm]?[jt]sx?$/, '')
}
