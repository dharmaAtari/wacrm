import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

// The service-role client skips row-level security (AGENTS.md, hard rule 2).
// A new file that imports it fails here until it is added to APPROVED, which
// is the moment to check that every query filters by an `account_id` from a
// checked session, API key or webhook.
//
// What this does NOT show:
// - that an approved file filters by account: the reasons below were true
//   when written, and only review keeps them true;
// - importers of a client handed on by someone else: a re-export from an
//   approved file, or `requireApiKey`, which returns a service-role client
//   in `ctx.supabase` (so v1 routes are not checked for `account_id`);
// - a load through another name for `require`, such as an alias or
//   `module['require']`;
// - a client built without the shared module (`supabase/admin.test.ts`
//   only looks for the key's name).
const SESSION = 'Session route: every query filters by the account of the signed-in caller.'
const SESSION_CONFIG = 'Session route: reads WhatsApp settings for the caller\'s account only.'
const REEXPORT = 'Re-exports the one client; makes no query.'
const ENGINE_SEND = 'Engine send: recipient, settings and message are tied to the account passed in.'

const APPROVED: Record<string, string> = {
  'lib/ai/admin-client.ts': REEXPORT,
  'lib/automations/admin-client.ts': REEXPORT,
  'lib/flows/admin-client.ts': REEXPORT,

  'lib/auth/platform-admin.ts':
    'Reads only the platform_admins row of the verified caller; no account data (decision 0004).',

  'lib/admin/organization-detail.ts':
    'Platform admin, one organization by the id in the URL: the caller passed requirePlatformAdmin; reads platform tables and head counts only (decision 0004).',
  'lib/admin/organizations.ts':
    'Platform admin, across accounts on purpose: the caller passed requirePlatformAdmin; reads platform tables and head counts only (decision 0004).',
  'lib/admin/platform.ts':
    'Platform admin, across accounts on purpose: the caller passed requirePlatformAdmin; reads platform tables and head counts only (decision 0004).',

  'app/api/account/invitations/route.ts':
    'Reads the seat limit and counts members and open invitations of the session account, after requireWritable(\'admin\').',
  'app/api/account/api-keys/route.ts':
    'Only inserts a key, with account and creator from the session, after requireWritable(\'admin\').',
  'app/api/account/usage/route.ts':
    'Reads limits and usage counts of the session account only, after requireRole(\'viewer\'); takes nothing from the request.',
  'app/api/ai/config/route.ts': SESSION,
  'app/api/ai/draft/route.ts': 'Session route: only writes a usage row for the caller\'s account.',
  'app/api/ai/test/route.ts': SESSION,
  'app/api/automations/route.ts': 'Session route: inserts into the account from the caller\'s profile.',
  'app/api/automations/[id]/route.ts': SESSION,
  'app/api/automations/[id]/duplicate/route.ts': SESSION,
  'app/api/flows/route.ts': 'Session route: inserts into the account from the caller\'s profile.',
  'app/api/flows/[id]/route.ts': 'Session route: filters by account, or by a flow id already matched to it.',
  'app/api/flows/[id]/activate/route.ts': 'Session route: matches the flow to the account before writing.',
  'app/api/quick-replies/route.ts': 'Session route: inserts into the caller\'s account.',
  'app/api/quick-replies/[id]/route.ts': SESSION,
  'app/api/whatsapp/broadcast/route.ts': SESSION_CONFIG,
  'app/api/whatsapp/broadcast/[id]/resume/route.ts':
    'Session route: claims the broadcast by account before delivering it.',
  'app/api/whatsapp/config/route.ts':
    'Session route: own settings; one cross-account read refuses a number another account holds.',
  'app/api/whatsapp/config/verify-registration/route.ts': SESSION_CONFIG,
  'app/api/whatsapp/health/route.ts': SESSION_CONFIG,
  'app/api/whatsapp/media/[mediaId]/route.ts': SESSION_CONFIG,
  'app/api/whatsapp/react/route.ts': SESSION_CONFIG,
  'app/api/whatsapp/templates/[id]/route.ts': SESSION_CONFIG,

  'app/api/whatsapp/webhook/route.ts':
    'Meta webhook: the account comes from the phone number after the signature check.',
  'app/api/flows/cron/route.ts':
    'Cron, secret required: sweeps timed-out flow runs of every account on purpose.',
  'app/api/health/route.ts': 'Public database ping; returns no data.',

  'lib/auth/api-context.ts': 'Hands the client to v1 routes with the account of a verified API key.',
  'lib/api-keys/store.ts':
    'Finds a key by its hash, which is what establishes the account, and reads that account\'s status.',

  'lib/ai/auto-reply.ts': 'Called by the webhook with its account; reads that account\'s conversation.',
  'lib/ai/config.ts': 'Loads AI settings filtered by the account passed in.',
  'lib/automations/due-executions.ts':
    'Cron only: takes due waiting runs of every account, rows only the service role can write.',
  'lib/automations/engine.ts':
    'Triggers and replies filter by the account passed in; cron sweeps cross accounts, then act as the automation row\'s account.',
  'lib/automations/meta-send.ts': ENGINE_SEND,
  'lib/automations/steps-tree.ts':
    'Steps are read and written by automation id only: every caller first matches the automation to its account. stepIdsTakenElsewhere reads step ids across accounts and returns only yes or no.',
  'lib/flows/engine.ts': 'Given the account by the webhook; works on that account\'s flows and runs.',
  'lib/flows/meta-send.ts': ENGINE_SEND,
  'lib/sending/gate.ts':
    'Calls authorize_send and release_quota for the account passed in, which refuses a contact of another account.',
  'lib/sending/opt-out.ts':
    'Changes or reads one contact\'s opt-out, filtered by the account passed in.',
  'lib/storage/media-access.ts':
    'Looks up which account owns a file; callers sign a URL only after that matches theirs.',
  'lib/whatsapp/broadcast-resume.ts':
    'Claims and plans by account; later writes use the broadcast id so claimed.',
  'lib/whatsapp/send-message.ts': 'Matches the conversation to the account passed in before sending.',
  'lib/whatsapp/template-route-helpers.ts': 'Loads WhatsApp credentials filtered by the account passed in.',
}

const SRC = fileURLToPath(new URL('../', import.meta.url))
const ADMIN = 'lib/supabase/admin'

// Reading and parsing all of src/ can pass the 5 s default under load.
const TREE_TIMEOUT = 30_000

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

/** `require` or `module.require`, with or without brackets around it. */
function isRequire(callee: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression
  if (ts.isIdentifier(callee)) return callee.text === 'require'
  return ts.isPropertyAccessExpression(callee) && callee.getText() === 'module.require'
}

/** What a file loads at run time: the path argument of each load (not types). */
function runtimeImports(path: string, source: string): ts.Node[] {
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

// The one computed import allowed, matched on the file and the exact argument.
// It loads a translation: `locale` there is limited to the four supported
// values, so it cannot name anything else.
const ALLOWED_COMPUTED = {
  file: 'i18n/request.ts',
  argument: '`../../messages/${locale}.json`',
}

/** Loads whose path is computed, so the guard cannot tell what they load. */
function computedImports(files: Map<string, string>): string[] {
  return [...files].flatMap(([path, source]) =>
    runtimeImports(path, source)
      .filter((specifier) => !ts.isStringLiteralLike(specifier))
      .map((specifier) => specifier.getText())
      .filter(
        (argument) => path !== ALLOWED_COMPUTED.file || argument !== ALLOWED_COMPUTED.argument,
      )
      .map((argument) => `${path}: ${argument}`),
  )
}

/** The module a name points at, as a path from src/ without its extension. */
function target(from: string, name: string): string | undefined {
  let path: string
  if (name.startsWith('@/')) path = resolve(SRC, name.slice(2).replace(/^\/+/, ''))
  else if (name.startsWith('.')) path = resolve(SRC, dirname(from), name)
  else return undefined
  return relative(SRC, path)
    .replaceAll('\\', '/')
    .replace(/\.[cm]?[jt]sx?$/, '')
}

/** Files that import the service-role module or any `admin-client` module. */
function adminImporters(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path, source]) =>
      runtimeImports(path, source).some((specifier) => {
        if (!ts.isStringLiteralLike(specifier)) return false
        const imported = target(path, specifier.text)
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

/** Admin routes that import the client, which none may, approved or not. */
function adminRouteImporters(files: Map<string, string>): string[] {
  return adminImporters(files).filter((path) => path.startsWith('app/api/admin/'))
}

const ADMIN_CODE = /^(app\/api\/admin|app\/admin|lib\/admin)\//

/** The names a file can be imported by, as `target` returns them. */
function moduleNames(path: string): string[] {
  const name = path.replace(/\.[cm]?[jt]sx?$/, '')
  return [name, name.replace(/\/index$/, '')]
}

/**
 * Imports, from outside the admin code, of lib/admin code that uses the client,
 * itself or through another lib/admin module. It reads across accounts, so
 * only code that has made the platform-admin check may reach it.
 */
function outsideAdminImports(files: Map<string, string>): string[] {
  const imports = (path: string, source: string) =>
    runtimeImports(path, source).flatMap((specifier) => {
      if (!ts.isStringLiteralLike(specifier)) return []
      return [{ text: specifier.text, module: target(path, specifier.text) ?? '' }]
    })

  const guarded = new Set<string>()
  const add = (path: string) => moduleNames(path).forEach((name) => guarded.add(name))
  adminImporters(files)
    .filter((path) => path.startsWith('lib/admin/'))
    .forEach(add)
  for (let size = -1; size !== guarded.size; ) {
    size = guarded.size
    for (const [path, source] of files) {
      if (!path.startsWith('lib/admin/')) continue
      if (imports(path, source).some(({ module }) => guarded.has(module))) add(path)
    }
  }

  return [...files]
    .filter(([path]) => !ADMIN_CODE.test(path))
    .flatMap(([path, source]) =>
      imports(path, source)
        .filter(({ module }) => guarded.has(module))
        .map(({ text }) => `${path}: ${text}`),
    )
}

describe('service-role guard', () => {
  it('fails an admin route that imports the client', () => {
    const fixture = new Map([
      ['app/api/admin/a/route.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['app/api/admin/b/route.ts', "import { supabaseAdmin } from '@/lib/flows/admin-client'"],
      ['app/api/admin/c/route.ts', "import { x } from '@/lib/admin/organizations'"],
      ['app/api/flows/route.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
    ])

    expect(adminRouteImporters(fixture)).toEqual([
      'app/api/admin/a/route.ts',
      'app/api/admin/b/route.ts',
    ])
  })

  it('fails an import of admin code that uses the client from outside the admin', () => {
    const fixture = new Map([
      ['lib/admin/data.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['lib/admin/flows.ts', "import { supabaseAdmin } from '@/lib/flows/admin-client'"],
      ['lib/admin/barrel/index.ts', "export * from '../data'"],
      ['lib/admin/plain.ts', "import type { X } from './data'"],

      ['lib/flows/a.ts', "import { x } from '@/lib/admin/data'"],
      ['components/b.tsx', "import { x } from '../lib/admin/flows'"],
      ['app/api/c/route.ts', "export * from '@/lib/admin/barrel'"],
      ['app/d/page.tsx', "const load = () => import('@/lib/admin/data.js')"],
      ['app/api/administrators/route.ts', "import '@/lib/admin/barrel/index'"],

      ['lib/e.ts', "import type { X } from '@/lib/admin/data'\nexport type { Y } from '@/lib/admin/data'"],
      ['lib/f.ts', "import { x } from '@/lib/admin/plain'"],
      ['app/admin/page.tsx', "import { x } from '@/lib/admin/data'"],
      ['app/api/admin/g/route.ts', "import { x } from '@/lib/admin/data'"],
    ])

    expect(outsideAdminImports(fixture)).toEqual([
      'lib/flows/a.ts: @/lib/admin/data',
      'components/b.tsx: ../lib/admin/flows',
      'app/api/c/route.ts: @/lib/admin/barrel',
      'app/d/page.tsx: @/lib/admin/data.js',
      'app/api/administrators/route.ts: @/lib/admin/barrel/index',
    ])
  })

  it('finds every way of importing the client', () => {
    const fixture = new Map([
      ['alias.ts', "import { supabaseAdmin } from '@/lib/supabase/admin'"],
      ['lib/flows/engine.ts', "import { supabaseAdmin } from './admin-client'"],
      ['lib/supabase/other.ts', "import { supabaseAdmin } from './admin'"],
      ['up.ts', "import { supabaseAdmin } from '../lib/ai/admin-client'"],
      ['reexport.ts', "export * from '@/lib/supabase/admin'"],
      ['lazy.ts', "const load = () => import('@/lib/supabase/admin')"],
      ['required.ts', "const admin = require('@/lib/supabase/admin')"],
      ['bracketed.cjs', "(require)('@/lib/supabase/admin')"],
      ['module.cjs', "module.require('@/lib/supabase/admin')"],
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
      'bracketed.cjs',
      'module.cjs',
    ])
  })

  it('refuses every extension and every spelling of the path', () => {
    for (const extension of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
      expect(isSource(`a.${extension}`), extension).toBe(true)
      expect(isSource(`a.test.${extension}`), extension).toBe(false)
    }
    const fixture = new Map([
      ['dots.ts', "import '@/lib/./supabase/admin'"],
      ['back.ts', "import '@/lib/x/../supabase//admin'"],
      ['out.ts', "import '@/../src/lib/supabase/admin'"],
      ['slash.ts', "import '@//lib/supabase/admin'"],
      ['suffix.mjs', "import '@/lib/supabase/admin.js'"],
      ['equals.cts', "import admin = require('@/lib/supabase/admin')"],
    ])

    expect(problems(fixture, []).unapproved).toEqual([...fixture.keys()])
  })

  it('refuses a computed import, all but the translation loader', () => {
    const messages = '`../../messages/${locale}.json`'
    const fixture = new Map([
      [
        'i18n/request.ts',
        [
          `await import(${messages})`,
          'await import(`../../messages/${other}.json`)',
          'await import(`../lib/supabase/${locale}`)',
          'await import(path)',
        ].join('\n'),
      ],
      ['elsewhere.ts', `await import(${messages})`],
      ['joined.ts', "await import('@/lib/supabase/' + 'admin')"],
      ['required.cjs', 'require(name)'],
      ['bracketed.cjs', '(require)(name)'],
      ['module.cjs', 'module.require(name)'],
      ['literal.ts', "await import(`./a`); await import('./b')"],
    ])

    expect(computedImports(fixture)).toEqual([
      'i18n/request.ts: `../../messages/${other}.json`',
      'i18n/request.ts: `../lib/supabase/${locale}`',
      'i18n/request.ts: path',
      `elsewhere.ts: ${messages}`,
      "joined.ts: '@/lib/supabase/' + 'admin'",
      'required.cjs: name',
      'bracketed.cjs: name',
      'module.cjs: name',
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
      found = problems(files, Object.keys(APPROVED))
    }, TREE_TIMEOUT)

    it('has at least 30 files to check', () => {
      expect(files.size).toBeGreaterThanOrEqual(30)
    })

    it('has no importer outside the approved list', () => {
      expect(found.unapproved.sort()).toEqual([])
    })

    it('has no admin route that imports the client', () => {
      expect(adminRouteImporters(files)).toEqual([])
    })

    it('has no import of service-role admin code from outside the admin', () => {
      expect(outsideAdminImports(files)).toEqual([])
    })

    it('has no computed import beyond the one exception', () => {
      expect(computedImports(files)).toEqual([])
    })

    it('has no stale entry on the approved list', () => {
      expect(found.stale).toEqual([])
    })
  })
})
