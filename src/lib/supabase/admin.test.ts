import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
// its limits and types, and meta-api.ts imports media-access.ts, which uses
// the service role. The import path exists, and keeping the server code out
// of the browser relies on the bundler removing it. No key can reach the
// browser (the variable is not public). Remove this once meta-api.ts is split.
const KNOWN_IMPORT = {
  from: 'lib/whatsapp/meta-api.ts',
  to: 'lib/storage/media-access.ts',
}

// Reading and parsing all of src/ can pass the 5 s default under load.
const TREE_TIMEOUT = 30_000

const EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs']

const isSource = (path: string) =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.test\.[cm]?[jt]sx?$/.test(path)

/** Every non-test source file under src/, keyed by its path from src/. */
function sourceFiles(): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/')
    if (!isSource(path)) continue
    files.set(path, readFileSync(join(SRC, path), 'utf8'))
  }
  return files
}

function parse(path: string, source: string) {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
}

function isClientFile(file: ts.SourceFile): boolean {
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement)) return false
    if (!ts.isStringLiteral(statement.expression)) return false
    if (statement.expression.text === 'use client') return true
  }
  return false
}

/** Module names a file pulls into its bundle (type-only imports do not). */
function runtimeImports(file: ts.SourceFile): string[] {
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
  visit(file)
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
  return ['', ...EXTENSIONS.map((e) => `.${e}`), ...EXTENSIONS.map((e) => `/index.${e}`)]
    .map((suffix) => base + suffix)
    .find((candidate) => files.has(candidate))
}

type Tree = Map<string, { client: boolean; imports: string[] }>

/** Each file parsed once: whether it is a client file, and what it imports. */
function parseTree(files: Map<string, string>): Tree {
  return new Map(
    [...files].map(([path, source]) => {
      const file = parse(path, source)
      const imports = runtimeImports(file)
        .map((name) => resolveImport(path, name, files))
        .filter((target) => target !== undefined)
      return [path, { client: isClientFile(file), imports }]
    }),
  )
}

/** `use client` files that reach the service-role module, directly or not. */
function clientImportersOfAdmin(
  tree: Tree,
  except?: typeof KNOWN_IMPORT,
): string[] {
  const reaches = (start: string) => {
    const seen = new Set([start])
    for (const path of seen) {
      for (const target of tree.get(path)!.imports) {
        if (path === except?.from && target === except.to) continue
        seen.add(target)
      }
    }
    return seen.has(ADMIN)
  }
  return [...tree]
    .filter(([path, file]) => file.client && reaches(path))
    .map(([path]) => path)
}

describe('service-role source guards', () => {
  let files: Map<string, string>
  let tree: Tree

  beforeAll(() => {
    files = sourceFiles()
    tree = parseTree(files)
  }, TREE_TIMEOUT)

  it('reads the service-role key in one file only', () => {
    expect(existsSync(SRC) && statSync(SRC).isDirectory()).toBe(true)
    expect(files.size).toBeGreaterThan(100)

    const mentioning = [...files]
      .filter(([, source]) => source.includes('SUPABASE_SERVICE_ROLE_KEY'))
      .map(([path]) => path)

    expect(mentioning).toEqual([ADMIN])
  }, TREE_TIMEOUT)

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

    expect(clientImportersOfAdmin(parseTree(fixture))).toEqual([
      'direct.tsx',
      'indirect.tsx',
      'lazy.tsx',
    ])
  })

  it('reads and follows every JavaScript and TypeScript extension', () => {
    for (const extension of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
      expect(isSource(`a.${extension}`), extension).toBe(true)
      expect(isSource(`a.test.${extension}`), extension).toBe(false)

      const fixture = new Map([
        [ADMIN, 'export const supabaseAdmin = () => null'],
        [`lib/middle.${extension}`, "import '@/lib/supabase/admin'"],
        [`lib/dir/index.${extension}`, "import '../middle'"],
        ['page.tsx', "'use client'\nimport './lib/dir'"],
      ])
      expect(clientImportersOfAdmin(parseTree(fixture)), extension).toEqual(['page.tsx'])
    }
  })

  it('excepts only the one known import, not everything behind meta-api', () => {
    const fixture = new Map([
      [ADMIN, 'export const supabaseAdmin = () => null'],
      ['lib/whatsapp/meta-api.ts', "import '@/lib/storage/media-access'\nimport './other'"],
      ['lib/storage/media-access.ts', "import '@/lib/supabase/admin'"],
      ['lib/whatsapp/other.ts', "import '@/lib/supabase/admin'"],
      ['page.tsx', "'use client'\nimport '@/lib/whatsapp/meta-api'"],
    ])

    expect(clientImportersOfAdmin(parseTree(fixture), KNOWN_IMPORT)).toEqual(['page.tsx'])
  })

  it('has no client file that imports the module', () => {
    const clientFiles = [...tree.values()].filter((file) => file.client)
    expect(clientFiles.length).toBeGreaterThan(30)

    expect(clientImportersOfAdmin(tree, KNOWN_IMPORT)).toEqual([])
  }, TREE_TIMEOUT)

  it('still needs its one known exception', () => {
    expect(clientImportersOfAdmin(tree)).not.toEqual([])
  }, TREE_TIMEOUT)
})
