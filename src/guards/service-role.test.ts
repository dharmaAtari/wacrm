import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

// The service-role client skips row-level security (AGENTS.md, hard rule 2).
// A new file that imports it fails here until it is added to APPROVED, which
// is the moment to check that every query filters by an `account_id` from a
// checked session, API key or webhook.
const APPROVED: string[] = [
  // The older names for the one client; they only re-export it.
  'lib/ai/admin-client.ts',
  'lib/automations/admin-client.ts',
  'lib/flows/admin-client.ts',

  // Session routes: the account comes from the caller's profile.
  'app/api/ai/config/route.ts',
  'app/api/ai/draft/route.ts',
  'app/api/ai/test/route.ts',
  'app/api/automations/route.ts',
  'app/api/automations/[id]/route.ts',
  'app/api/automations/[id]/duplicate/route.ts',
  'app/api/flows/route.ts',
  'app/api/flows/[id]/route.ts',
  'app/api/flows/[id]/activate/route.ts',
  'app/api/quick-replies/route.ts',
  'app/api/quick-replies/[id]/route.ts',
  'app/api/whatsapp/broadcast/route.ts',
  'app/api/whatsapp/broadcast/[id]/resume/route.ts',
  'app/api/whatsapp/config/route.ts',
  'app/api/whatsapp/config/verify-registration/route.ts',
  'app/api/whatsapp/health/route.ts',
  'app/api/whatsapp/media/[mediaId]/route.ts',
  'app/api/whatsapp/react/route.ts',
  'app/api/whatsapp/templates/[id]/route.ts',

  // No user: a signed webhook, a cron secret, or a database ping.
  'app/api/whatsapp/webhook/route.ts',
  'app/api/flows/cron/route.ts',
  'app/api/health/route.ts',

  // API keys: the lookup that establishes the account.
  'lib/auth/api-context.ts',
  'lib/api-keys/store.ts',

  // Server logic that is given the account by one of the callers above.
  'lib/ai/auto-reply.ts',
  'lib/ai/config.ts',
  'lib/automations/due-executions.ts',
  'lib/automations/engine.ts',
  'lib/automations/meta-send.ts',
  'lib/automations/steps-tree.ts',
  'lib/flows/engine.ts',
  'lib/flows/meta-send.ts',
  'lib/storage/media-access.ts',
  'lib/whatsapp/broadcast-resume.ts',
  'lib/whatsapp/send-message.ts',
  'lib/whatsapp/template-route-helpers.ts',
]

const SRC = fileURLToPath(new URL('../', import.meta.url))
const ADMIN = 'lib/supabase/admin'

// Reading and parsing all of src/ can pass the 5 s default under load.
const TREE_TIMEOUT = 30_000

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

/** Module names a file loads at run time (type-only imports do not count). */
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
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0]
    }
    if (specifier && ts.isStringLiteralLike(specifier)) names.push(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true))
  return names
}

/** The module a name points at, as a path from src/ without its extension. */
function target(from: string, name: string): string | undefined {
  if (name.startsWith('@/')) return name.slice(2)
  if (!name.startsWith('.')) return undefined
  return relative(SRC, resolve(SRC, dirname(from), name)).replaceAll('\\', '/')
}

/** Files that import the service-role module or any `admin-client` module. */
function adminImporters(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path, source]) =>
      runtimeImports(path, source).some((name) => {
        const imported = target(path, name)?.replace(/\.[jt]sx?$/, '')
        return imported === ADMIN || imported?.split('/').at(-1) === 'admin-client'
      }),
    )
    .map(([path]) => path)
}

function problems(files: Map<string, string>, approved: string[]) {
  const importers = adminImporters(files)
  return {
    unapproved: importers.filter((path) => !approved.includes(path)),
    stale: approved.filter((path) => !importers.includes(path)),
  }
}

describe('service-role guard', () => {
  it('finds every way of importing the client', () => {
    const fixture = new Map([
      ['alias.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['lib/flows/engine.ts', "import { supabaseAdmin } from './admin-client'"],
      ['lib/supabase/other.ts', "import { supabaseAdmin } from './admin'"],
      ['up.ts', "import { supabaseAdmin } from '../lib/ai/admin-client'"],
      ['reexport.ts', "export * from '@/lib/supabase/admin'"],
      ['lazy.ts', "const load = () => import('@/lib/supabase/admin')"],
      ['required.ts', "const admin = require('@/lib/supabase/admin')"],
      ['types.ts', "import type { X } from '@/lib/supabase/admin'"],
      ['comment.ts', "// import { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['unrelated.ts', "import { x } from '@/lib/supabase/server'\nimport y from './admin'"],
    ])

    expect(problems(fixture, []).unapproved).toEqual([
      'alias.ts',
      'lib/flows/engine.ts',
      'lib/supabase/other.ts',
      'up.ts',
      'reexport.ts',
      'lazy.ts',
      'required.ts',
    ])
  })

  it('reports an approved file that is gone or no longer imports the client', () => {
    const fixture = new Map([
      ['uses.ts', "import '@/lib/supabase/admin'"],
      ['stopped.ts', 'export const x = 1'],
    ])

    expect(problems(fixture, ['uses.ts', 'stopped.ts', 'deleted.ts'])).toEqual({
      unapproved: [],
      stale: ['stopped.ts', 'deleted.ts'],
    })
  })

  describe('the source tree', () => {
    let files: Map<string, string>
    let found: ReturnType<typeof problems>

    beforeAll(() => {
      files = sourceFiles()
      found = problems(files, APPROVED)
    }, TREE_TIMEOUT)

    it('has at least 30 files to check', () => {
      expect(files.size).toBeGreaterThanOrEqual(30)
    })

    it('has no importer outside the approved list', () => {
      expect(found.unapproved.sort()).toEqual([])
    })

    it('has no stale entry on the approved list', () => {
      expect(found.stale).toEqual([])
    })
  })
})
