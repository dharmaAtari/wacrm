import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'

import { runtimeImports, sourceFiles, target, TREE_TIMEOUT } from './source-imports'

// Every message is authorised by the send gate (decision 0007), so only
// src/lib/sending/ may load meta-api's send functions.
//
// What this does NOT show: a computed import (service-role.test.ts refuses
// those), a function handed on by code inside src/lib/sending/, a request
// built to Meta without meta-api, or a load through another name for
// `require`: an alias, `module['require']` or `createRequire`.
const META = "'@/lib/whatsapp/meta-api'"

const SENDS = [
  'sendTextMessage',
  'sendTemplateMessage',
  'sendMediaMessage',
  'sendInteractiveButtons',
  'sendInteractiveList',
  'sendReactionMessage',
  'sendTypingIndicator',
]

const META_MODULE = 'lib/whatsapp/meta-api'
const TYPING = 'sendTypingIndicator'
const TYPING_FILE = 'lib/ai/auto-reply.ts'

/** The names one load of meta-api takes; null when it takes the module. */
function namesTaken(load: ts.Node): string[] | null {
  if (ts.isImportDeclaration(load)) {
    const clause = load.importClause
    // An import for its effect alone binds no name.
    if (!clause) return []
    const bindings = clause.namedBindings
    if (clause.name || !bindings || !ts.isNamedImports(bindings)) return null
    return bindings.elements
      .filter((e) => !e.isTypeOnly)
      .map((e) => (e.propertyName ?? e.name).text)
  }
  if (ts.isExportDeclaration(load)) {
    const clause = load.exportClause
    if (!clause || !ts.isNamedExports(clause)) return null
    return clause.elements
      .filter((e) => !e.isTypeOnly)
      .map((e) => (e.propertyName ?? e.name).text)
  }
  // A dynamic import, a require or an import-require.
  return null
}

/** Loads of a send function, or of all of meta-api, outside the gate. */
function sendImportProblems(files: Map<string, string>): string[] {
  return [...files]
    .filter(([path]) => !path.startsWith('lib/sending/'))
    .flatMap(([path, source]) =>
      runtimeImports(path, source).flatMap((specifier) => {
        if (!ts.isStringLiteralLike(specifier)) return []
        if (target(path, specifier.text) !== META_MODULE) return []
        const names = namesTaken(specifier.parent)
        if (!names) return [`${path}: the whole module`]
        return names
          .filter((name) => SENDS.includes(name))
          .filter((name) => !(name === TYPING && path === TYPING_FILE))
          .map((name) => `${path}: ${name}`)
      }),
    )
}

const problemsIn = (source: string, path = 'lib/x.ts') =>
  sendImportProblems(new Map([[path, source]]))

describe('send-gate guard', () => {
  it.each(SENDS)('fails a named and a renamed import or re-export of %s', (name) => {
    for (const source of [
      `import { ${name} } from ${META}`,
      `import { ${name} as other } from ${META}`,
      `export { ${name} } from ${META}`,
      `export { ${name} as other } from ${META}`,
      `import { '${name}' as other } from ${META}`,
    ]) {
      expect(problemsIn(source), source).toEqual([`lib/x.ts: ${name}`])
    }
  })

  it.each([
    ['a namespace import', `import * as meta from ${META}`],
    ['a default import', `import meta from ${META}`],
    ['a re-export of everything', `export * from ${META}`],
    ['a namespace re-export', `export * as meta from ${META}`],
    ['a dynamic import', `const meta = await import(${META})`],
    ['a require', `const meta = require(${META})`],
    ['an import-require', `import meta = require(${META})`],
    ['a relative path', "import * as meta from './whatsapp/meta-api.js'"],
  ])('fails %s', (_name, source) => {
    expect(problemsIn(source)).toEqual(['lib/x.ts: the whole module'])
  })

  it('lets through the gate, types, other names and the one typing indicator', () => {
    expect(problemsIn(`import { sendTextMessage } from ${META}`, 'lib/sending/gate.ts')).toEqual([])
    expect(problemsIn(`import type { MediaKind } from ${META}`)).toEqual([])
    expect(problemsIn(`import { type sendTextMessage, getMediaUrl } from ${META}`)).toEqual([])
    expect(problemsIn(`export type { MediaKind } from ${META}`)).toEqual([])
    expect(problemsIn(`import { sendTypingIndicator } from ${META}`, 'lib/ai/auto-reply.ts')).toEqual([])
    expect(problemsIn(`import { sendTextMessage } from ${META}`, 'lib/ai/auto-reply.ts')).toEqual([
      'lib/ai/auto-reply.ts: sendTextMessage',
    ])
  })

  describe('the source tree', () => {
    let files: Map<string, string>
    beforeAll(() => {
      files = sourceFiles()
    }, TREE_TIMEOUT)

    it('has the files that send', () => {
      expect(files.has('lib/sending/gate.ts')).toBe(true)
      expect(files.has('lib/whatsapp/meta-api.ts')).toBe(true)
    })

    it('has no send function loaded outside the gate', () => {
      expect(sendImportProblems(files)).toEqual([])
    }, TREE_TIMEOUT)
  })
})
