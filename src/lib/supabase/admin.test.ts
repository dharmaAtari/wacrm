import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const createClient = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient }))

const URL_VALUE = 'http://127.0.0.1:54321'
const SERVICE_VALUE = 'dummy-service-value'
const ANON_VALUE = 'dummy-anon-value'

describe('supabaseAdmin', () => {
  beforeEach(() => {
    vi.resetModules()
    createClient.mockReset()
    createClient.mockImplementation(() => ({}))
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', URL_VALUE)
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SERVICE_VALUE)
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', ANON_VALUE)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('builds one client from the two environment values', async () => {
    const { supabaseAdmin } = await import('./admin')

    const first = supabaseAdmin()

    expect(supabaseAdmin()).toBe(first)
    expect(createClient).toHaveBeenCalledTimes(1)
    expect(createClient).toHaveBeenCalledWith(URL_VALUE, SERVICE_VALUE)
  })

  it('is the client every admin-client module hands out', async () => {
    const { supabaseAdmin } = await import('./admin')

    for (const path of [
      '../ai/admin-client',
      '../automations/admin-client',
      '../flows/admin-client',
    ]) {
      const reexport = await import(/* @vite-ignore */ path)
      expect(reexport.supabaseAdmin).toBe(supabaseAdmin)
    }
  })

  it('builds nothing and does not throw when only imported', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', undefined)
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', undefined)

    await expect(import('./admin')).resolves.toBeDefined()
    expect(createClient).not.toHaveBeenCalled()
  })

  it.each(['SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL'])(
    'refuses without %s, naming no key and using no other',
    async (name) => {
      vi.stubEnv(name, undefined)
      const { supabaseAdmin } = await import('./admin')

      let message = ''
      try {
        supabaseAdmin()
      } catch (error) {
        message = (error as Error).message
      }

      expect(message).toContain(name)
      expect(message).not.toContain(SERVICE_VALUE)
      expect(message).not.toContain(ANON_VALUE)
      expect(createClient).not.toHaveBeenCalled()
    },
  )
})

// ---------------------------------------------------------------------------
// Source guards
// ---------------------------------------------------------------------------

const SRC = fileURLToPath(new URL('../../', import.meta.url))
const ADMIN = 'lib/supabase/admin.ts'

// Known since before this guard: browser components import meta-api.ts for
// its limits and types, and it imports media-access.ts, which uses the
// service role. No key reaches the browser (the variable is not public),
// but the code is bundled. Remove this once meta-api.ts is split.
const KNOWN_PATH = 'lib/whatsapp/meta-api.ts'

/** Every non-test TypeScript file under src/, keyed by its path from src/. */
function sourceFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!/\.tsx?$/.test(path) || /\.test\.tsx?$/.test(path)) continue
    files.set(path, readFileSync(join(SRC, path), 'utf8'))
  }
  return files
}

function parse(path: string, source: string) {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
}

function isClientFile(path: string, source: string): boolean {
  for (const statement of parse(path, source).statements) {
    if (!ts.isExpressionStatement(statement)) return false
    if (!ts.isStringLiteral(statement.expression)) return false
    if (statement.expression.text === 'use client') return true
  }
  return false
}

/** Module names a file pulls into its bundle (type-only imports do not). */
function runtimeImports(path: string, source: string): string[] {
  const names: string[] = []
  const visit = (node: ts.Node) => {
    let specifier: ts.Node | undefined
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      specifier = node.arguments[0]
    }
    if (specifier && ts.isStringLiteral(specifier)) names.push(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(parse(path, source))
  return names
}

function resolveImport(
  from: string,
  name: string,
  files: Map<string, string>,
): string | undefined {
  let base: string
  if (name.startsWith('@/')) base = name.slice(2)
  else if (name.startsWith('.')) {
    base = relative(SRC, resolve(SRC, dirname(from), name)).replaceAll('\\', '/')
  } else return undefined
  return ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
    .map((suffix) => base + suffix)
    .find((candidate) => files.has(candidate))
}

/** `use client` files that reach the service-role module, directly or not. */
function clientImportersOfAdmin(
  files: Map<string, string>,
  notThrough?: string,
): string[] {
  // Parsed once: many client files share the same imports.
  const imports = new Map<string, string[]>()
  const importsOf = (path: string) => {
    let names = imports.get(path)
    if (!names) imports.set(path, (names = runtimeImports(path, files.get(path)!)))
    return names
  }
  const reaches = (start: string) => {
    const seen = new Set([start])
    for (const path of seen) {
      if (path === notThrough) continue
      for (const name of importsOf(path)) {
        const target = resolveImport(path, name, files)
        if (target) seen.add(target)
      }
    }
    return seen.has(ADMIN)
  }
  return [...files]
    .filter(([path, source]) => isClientFile(path, source) && reaches(path))
    .map(([path]) => path)
}

describe('service-role source guards', () => {
  const files = sourceFiles()

  it('reads the service-role key in one file only', () => {
    expect(existsSync(SRC) && statSync(SRC).isDirectory()).toBe(true)
    expect(files.size).toBeGreaterThan(100)

    const mentioning = [...files]
      .filter(([, source]) => source.includes('SUPABASE_SERVICE_ROLE_KEY'))
      .map(([path]) => path)

    expect(mentioning).toEqual([ADMIN])
  })

  it('catches a client file that imports the module, directly or through another', () => {
    const fixture = new Map([
      [ADMIN, 'export const supabaseAdmin = () => null'],
      ['lib/flows/admin-client.ts', "export { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['direct.tsx', "'use client'\nimport { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['indirect.tsx', '"use client"\nimport x from \'./lib/flows/admin-client\''],
      ['lazy.tsx', "'use client'\nconst load = () => import('./lib/supabase/admin')"],
      ['types.tsx', "'use client'\nimport type { X } from '@/lib/supabase/admin'"],
      ['server.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
    ])

    expect(clientImportersOfAdmin(fixture)).toEqual([
      'direct.tsx',
      'indirect.tsx',
      'lazy.tsx',
    ])
  })

  it('has no client file that imports the module', () => {
    const clientFiles = [...files].filter(([path, source]) => isClientFile(path, source))
    expect(clientFiles.length).toBeGreaterThan(30)

    expect(clientImportersOfAdmin(files, KNOWN_PATH)).toEqual([])
  })

  it('still needs its one known path', () => {
    expect(clientImportersOfAdmin(files)).not.toEqual([])
  })
})
