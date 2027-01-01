import { beforeAll, describe, expect, it } from 'vitest'
import ts from 'typescript'
import { TREE_TIMEOUT, sourceFiles } from './route-methods'

// The admin code reads across accounts with the service role (decision 0004,
// item 1), so it must never read what a business wrote or received. Under
// src/lib/admin/:
// - rows are read only from the tables in READABLE; any other table may only
//   be counted, with `.select(..., { head: true })`;
// - a head count is filtered only on the columns in COUNT_FILTERS, is awaited
//   where it is written, and takes no second select;
// - a select may not embed a table that is not in READABLE;
// - nothing is inserted, updated, upserted or deleted: writes go through the
//   `admin_*` functions. Any method with one of those names is refused,
//   whatever it is called on;
// - only `admin_*` functions and discard_empty_pending_account are called;
// - none of these methods is reached with brackets.
// A name or column list that is not written out is refused.
//
// What this does NOT show: reads made by a module this code imports from
// elsewhere, a request built by hand, a method reached by a computed name
// (`client[name]`) or taken apart (`const { from } = client`).

const READABLE = new Set([
  'accounts',
  'profiles',
  'plans',
  'platform_admins',
  'platform_settings',
  'platform_audit_log',
])
const OTHER_FUNCTIONS = new Set(['discard_empty_pending_account'])
const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const BRACKETED = new Set(['from', 'rpc', ...WRITES])
// A filtered count answers a question about the column, so content columns
// would leak what was written. Only these may be asked about.
const COUNT_FILTER_COLUMNS = new Set(['id', 'account_id', 'user_id', 'status', 'created_at'])
const COUNT_FILTERS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'not', 'filter',
])
/** Chained on a count without changing what is asked. */
const COUNT_ENDINGS = new Set(['throwOnError', 'abortSignal'])

/** A name written out in the source, or undefined. */
const literal = (node: ts.Node | undefined) =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined

/** The method called on the result of `call`, and that call, if there is one. */
function chained(call: ts.CallExpression) {
  const access = call.parent
  if (!ts.isPropertyAccessExpression(access)) return undefined
  const next = access.parent
  if (!ts.isCallExpression(next) || next.expression !== access) return undefined
  return { method: access.name.text, call: next }
}

/** The select directly on `call`, if it returns no rows. */
function headCount(call: ts.CallExpression): ts.CallExpression | undefined {
  const select = chained(call)
  if (select?.method !== 'select') return undefined
  const options = select.call.arguments[1]
  if (!options || !ts.isObjectLiteralExpression(options)) return undefined
  // A spread or a computed key could take `head` back.
  let head = false
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return undefined
    if (property.name.text === 'head') {
      head = property.initializer.kind === ts.SyntaxKind.TrueKeyword
    }
  }
  return head ? select.call : undefined
}

/**
 * Whether the query built by `node` is run where it is written, so nothing
 * more can be chained on it out of sight.
 */
function isRunHere(node: ts.Node): boolean {
  const { parent } = node
  if (ts.isAwaitExpression(parent) || ts.isExpressionStatement(parent)) return true
  return (
    ts.isArrayLiteralExpression(parent) &&
    ts.isCallExpression(parent.parent) &&
    /^Promise\.(all|allSettled)$/.test(parent.parent.expression.getText()) &&
    isRunHere(parent.parent)
  )
}

/** What is wrong with what is chained on a head count. */
function countProblems(select: ts.CallExpression): string[] {
  const problems: string[] = []
  let end = select
  for (let next = chained(end); next && next.method !== 'then'; next = chained(end)) {
    const { method, call } = next
    end = call
    if (COUNT_ENDINGS.has(method)) continue
    const column = literal(call.arguments[0])
    if (!COUNT_FILTERS.has(method) || column === undefined) problems.push(method)
    else if (!COUNT_FILTER_COLUMNS.has(column)) problems.push(column)
  }
  const then = chained(end)?.method === 'then'
  if (!then && !isRunHere(end)) problems.push('head count not awaited')
  return problems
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

/** What the admin code reads or writes that it must not, as `path: what`. */
function contentReads(files: Map<string, string>): string[] {
  const found: string[] = []
  for (const [path, source] of files) {
    if (!path.startsWith('lib/admin/')) continue
    const visit = (node: ts.Node) => {
      ts.forEachChild(node, visit)
      if (ts.isElementAccessExpression(node)) {
        const method = literal(node.argumentExpression)
        if (method && BRACKETED.has(method)) found.push(`${path}: ${method}`)
        return
      }
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
      const { name, expression: receiver } = node.expression
      const first = node.arguments[0]
      const value = literal(first)
      const refuse = () => found.push(`${path}: ${value ?? node.getText()}`)

      if (WRITES.has(name.text)) {
        found.push(`${path}: ${name.text}`)
      } else if (name.text === 'from' && receiver.getText() !== 'Array') {
        const count = headCount(node)
        if (value === undefined || (!READABLE.has(value) && !count)) refuse()
        else if (count && !READABLE.has(value)) {
          for (const problem of countProblems(count)) found.push(`${path}: ${problem}`)
        }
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

  it('fails a write to any table', () => {
    for (const method of ['insert', 'update', 'upsert', 'delete']) {
      for (const source of [
        `db.from('accounts').${method}(a)`,
        `const q = db.from('plans'); q.${method}(a)`,
        `db.from('platform_settings')['${method}'](a)`,
      ]) {
        expect(lib(source), source).toEqual([`lib/admin/x.ts: ${method}`])
      }
    }
  })

  it('fails a head count filtered on anything but a plain column', () => {
    const count = "db.from('messages').select('id', { count: 'exact', head: true })"
    for (const [filter, what] of [
      [".eq('content_text', x)", 'content_text'],
      [".eq('account_id', id).ilike('content_text', x)", 'content_text'],
      [".like('note_text', x)", 'note_text'],
      [".not('content', 'is', null)", 'content'],
      [".filter('body_text', 'ilike', x)", 'body_text'],
      [".textSearch('fts', x)", 'textSearch'],
      [".or('content_text.ilike.%a%')", 'or'],
      ['.match({ content_text: x })', 'match'],
      ['.eq(column, x)', 'eq'],
    ]) {
      expect(lib(`await ${count}${filter}`), filter).toEqual([`lib/admin/x.ts: ${what}`])
    }
  })

  it('fails a head count kept where more could be chained on it', () => {
    const count = "db.from('messages').select('id', { head: true })"
    for (const source of [
      `const q = ${count}`,
      `const q = ${count}.eq('account_id', id)`,
      `function f() { return ${count} }`,
      `const all = [${count}]`,
      `use(${count})`,
    ]) {
      expect(lib(source), source).toEqual(['lib/admin/x.ts: head count not awaited'])
    }
    expect(
      lib(`await Promise.all([${count}.eq('account_id', a).neq('user_id', b)])
           const { count } = await ${count}.in('status', s).gte('created_at', t)`),
    ).toEqual([])
  })

  it('fails a second select after a head count', () => {
    for (const source of [
      "await db.from('messages').select('id', { head: true }).select('content_text')",
      "await db.from('messages').select('id', { head: true }).eq('account_id', a).select()",
    ]) {
      expect(lib(source), source).toContain('lib/admin/x.ts: select')
    }
  })

  it('fails from and rpc reached with brackets', () => {
    for (const [source, what] of [
      ["db['from']('messages').select('content_text')", 'from'],
      ["db[`rpc`]('match_ai_knowledge_fts', a)", 'rpc'],
      ["const read = db['from']", 'from'],
      ["db['rpc'].call(db, name)", 'rpc'],
    ]) {
      expect(lib(source), source).toContain(`lib/admin/x.ts: ${what}`)
    }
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
