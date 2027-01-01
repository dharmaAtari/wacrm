import { beforeAll, describe, expect, it } from 'vitest'
import ts from 'typescript'
import { TREE_TIMEOUT, sourceFiles } from './route-methods'

// The admin code reads across accounts with the service role (decision 0004,
// item 1), so it must never read what a business wrote or received. Under
// src/lib/admin/:
// - rows are read only from the tables in READABLE; any other table may only
//   be counted, with `.select(..., { head: true })`;
// - a select may not embed a table that is not in READABLE;
// - only `admin_*` functions and discard_empty_pending_account are called.
// A name or column list that is not written out is refused.
//
// What this does NOT show: reads made by a module this code imports from
// elsewhere, a request built by hand, or a method reached as `client['from']`.

const READABLE = new Set([
  'accounts',
  'profiles',
  'plans',
  'platform_admins',
  'platform_settings',
  'platform_audit_log',
])
const OTHER_FUNCTIONS = new Set(['discard_empty_pending_account'])

/** What the admin code reads that it must not, as `path: what`. */
/** A name written out in the source, or undefined. */
const literal = (node: ts.Node | undefined) =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined

/** Whether `call` is directly followed by a select that returns no rows. */
function isHeadCount(call: ts.CallExpression): boolean {
  const access = call.parent
  if (!ts.isPropertyAccessExpression(access) || access.name.text !== 'select') return false
  const select = access.parent
  if (!ts.isCallExpression(select) || select.expression !== access) return false
  const options = select.arguments[1]
  if (!options || !ts.isObjectLiteralExpression(options)) return false
  // A spread or a computed key could take `head` back.
  let head = false
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return false
    if (property.name.text === 'head') {
      head = property.initializer.kind === ts.SyntaxKind.TrueKeyword
    }
  }
  return head
}

/** Whether a column list embeds only readable tables. */
function embedsOnlyReadable(columns: string): boolean {
  // `alias:table!hint(`, with or without `...` in front.
  const embeds = [...columns.matchAll(/(\w+)\s*(?:!\s*\w+\s*)*\(/g)]
  return (
    embeds.length === columns.split('(').length - 1 &&
    embeds.every(([, table]) => READABLE.has(table))
  )
}

function contentReads(files: Map<string, string>): string[] {
  const found: string[] = []
  for (const [path, source] of files) {
    if (!path.startsWith('lib/admin/')) continue
    const visit = (node: ts.Node) => {
      ts.forEachChild(node, visit)
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
      const { name, expression: receiver } = node.expression
      const first = node.arguments[0]
      const value = literal(first)
      const refuse = () => found.push(`${path}: ${value ?? node.getText()}`)

      if (name.text === 'from' && receiver.getText() !== 'Array') {
        if (value === undefined || (!READABLE.has(value) && !isHeadCount(node))) refuse()
      } else if (name.text === 'rpc') {
        if (!value?.startsWith('admin_') && !OTHER_FUNCTIONS.has(value ?? '')) refuse()
      } else if (name.text === 'select' && first) {
        if (value === undefined || !embedsOnlyReadable(value)) refuse()
      }
    }
    visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true))
  }
  return found
}

const lib = (source: string) => contentReads(new Map([['lib/admin/x.ts', source]]))

describe('admin-no-content guard', () => {
  it('fails a read of rows from a customer table', () => {
    for (const table of [
      'contacts',
      'conversations',
      'messages',
      'contact_notes',
      'ai_knowledge_documents',
      'ai_knowledge_chunks',
      'message_templates',
      'broadcasts',
    ]) {
      expect(lib(`db.from('${table}').select('id')`), table).toEqual([`lib/admin/x.ts: ${table}`])
    }
  })

  it('fails every use of such a table but a head count', () => {
    for (const source of [
      "db.from('messages').select('id', { count: 'exact' })",
      "db.from('messages').select('id', { count: 'exact', head: false })",
      "db.from('messages').select('id', { head: true, ...options })",
      "db.from('messages').select('id', options)",
      "db.from('messages').update({ a: 1 })",
      "const q = db.from('messages')",
      "db.storage.from('chat-media').download(path)",
    ]) {
      expect(lib(source), source).toHaveLength(1)
    }
  })

  it('passes a head count, the platform reads and Array.from', () => {
    expect(
      lib(`
        db.from('contacts').select('id', { count: 'exact', head: true }).eq('account_id', id)
        db.from('accounts').select('id, name, owner:profiles!owner_fk(email), plans (id)')
        db.from('platform_settings').select()
        Array.from(items)
      `),
    ).toEqual([])
  })

  it('fails a customer table embedded in an allowed read', () => {
    for (const columns of [
      "'id, contacts(*)'",
      "'id, owner:messages!account_id(content_text)'",
      "'id, ...conversations(id)'",
      "'profiles(email, contact_notes(note_text))'",
      "'id, owner:(email)'",
      'columns',
    ]) {
      expect(lib(`db.from('accounts').select(${columns})`), columns).toHaveLength(1)
      expect(lib(`const q = db.from('accounts'); q.select(${columns})`), columns).toHaveLength(1)
    }
  })

  it('fails a table or a function it cannot name, and other functions', () => {
    for (const source of [
      'db.from(table).select()',
      "db.rpc('match_ai_knowledge_fts', args)",
      'db.rpc(name)',
    ]) {
      expect(lib(source), source).toHaveLength(1)
    }
    expect(
      lib("db.rpc('admin_update_plan', a); db.rpc('discard_empty_pending_account', b)"),
    ).toEqual([])
  })

  it('reads only src/lib/admin', () => {
    const fixture = new Map([
      ['lib/flows/engine.ts', "db.from('messages').select('id')"],
      ['lib/admin/deep/x.ts', "db.from('messages').select('id')"],
    ])

    expect(contentReads(fixture)).toEqual(['lib/admin/deep/x.ts: messages'])
  })

  describe('the source tree', () => {
    let files: Map<string, string>

    beforeAll(() => {
      files = sourceFiles()
    }, TREE_TIMEOUT)

    // There may be no admin code yet, so show that the reader sees src/lib.
    it('reads the code under src/lib', () => {
      expect(files.has('lib/auth/roles.ts')).toBe(true)
    })

    it('has no read of customer content in the admin code', () => {
      expect(contentReads(files)).toEqual([])
    })
  })
})
