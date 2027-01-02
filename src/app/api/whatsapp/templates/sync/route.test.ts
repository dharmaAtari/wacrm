import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { templateSendCategory } from '@/lib/whatsapp/template-send-category'
import type { MessageTemplate } from '@/types'

const templateUpdates: { patch: Record<string, unknown>; id: unknown }[] = []
const templateInserts: Record<string, unknown>[] = []
let localTemplates: { id: string }[] = []
let wabaId = 'WABA-1'

// A signed-in browser role may not write templates (migration 089), so the
// caller's own client refuses and only the service-role one saves.
const DENIED = { code: '42501', message: 'permission denied for table message_templates' }
const updateFilters: [string, unknown][][] = []

function makeSupabaseMock(serviceRole = false) {
  function builder(table: string) {
    const filters: [string, unknown][] = []
    let pendingUpdate: Record<string, unknown> | null = null
    let inserting = false

    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme', status: 'active' }, error: null }
        case 'whatsapp_config':
          return {
            data: { id: 'cfg-1', account_id: 'acct-1', waba_id: wabaId, access_token: 'enc' },
            error: null,
          }
        case 'message_templates':
          return { data: localTemplates, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'order', 'limit']) b[m] = vi.fn(chain)
    b.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value])
      if (pendingUpdate && serviceRole && column === 'id') {
        updateFilters.push(filters)
        templateUpdates.push({ patch: pendingUpdate, id: value })
      }
      return b
    })
    b.update = vi.fn((patch: Record<string, unknown>) => {
      pendingUpdate = patch
      return b
    })
    b.insert = vi.fn((row: Record<string, unknown>) => {
      inserting = true
      if (table === 'message_templates' && serviceRole) templateInserts.push(row)
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => {
      if (table === 'message_templates') {
        return localTemplates.length > 1
          ? { data: null, error: { message: 'multiple rows returned' } }
          : { data: localTemplates[0] ?? null, error: null }
      }
      return result()
    })
    b.then = (resolve: (v: unknown) => unknown) => {
      if ((pendingUpdate || inserting) && !serviceRole) return resolve({ data: null, error: DENIED })
      return resolve(pendingUpdate || table !== 'message_templates' ? { data: null, error: null } : result())
    }
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'syncing-admin' } }, error: null })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()
let adminMock = makeSupabaseMock(true)

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => adminMock }))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc'),
  isLegacyFormat: vi.fn(() => false),
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

/** Just enough of a client for resolveTemplateRow. */
function rowsDb(rows: unknown[]) {
  const query = {
    select: () => query,
    eq: () => query,
    then: (resolve: (r: { data: unknown[] }) => unknown) => resolve({ data: rows }),
  }
  return { from: () => query } as unknown as SupabaseClient
}

const META_TEMPLATE = {
  id: 'meta-1',
  name: 'order_update',
  language: 'en_US',
  status: 'APPROVED',
  category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Hello {{1}}' }],
}

beforeEach(() => {
  __resetRateLimitForTests()
  templateUpdates.length = 0
  templateInserts.length = 0
  updateFilters.length = 0
  localTemplates = []
  wabaId = 'WABA-1'
  supabaseMock = makeSupabaseMock()
  adminMock = makeSupabaseMock(true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ data: [META_TEMPLATE] }), { status: 200 })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST /api/whatsapp/templates/sync', () => {
  it('updates an existing row without taking over its author', async () => {
    localTemplates = [{ id: 'local-1' }]

    const res = await POST()
    const body = await res.json()

    expect(body).toMatchObject({ success: true, updated: 1, inserted: 0 })
    expect(templateUpdates).toHaveLength(1)
    expect(templateUpdates[0].id).toBe('local-1')
    expect(templateUpdates[0].patch).not.toHaveProperty('user_id')
    expect(templateUpdates[0].patch).toMatchObject({
      account_id: 'acct-1',
      meta_template_id: 'meta-1',
      status: 'APPROVED',
      category: 'Utility',
    })
    // The service role skips row-level security, so the write names the account.
    expect(updateFilters[0]).toContainEqual(['account_id', 'acct-1'])
  })

  it('records the syncing admin as the author of a newly imported row', async () => {
    const res = await POST()
    const body = await res.json()

    expect(body).toMatchObject({ success: true, inserted: 1, updated: 0 })
    expect(templateInserts[0]).toMatchObject({
      account_id: 'acct-1',
      user_id: 'syncing-admin',
      name: 'order_update',
      category: 'Utility',
      status: 'APPROVED',
      meta_template_id: 'meta-1',
      waba_id: 'WABA-1',
    })
  })

  it('keeps the account it asked Meta about when the config changes meanwhile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        wabaId = 'WABA-2'
        return new Response(JSON.stringify({ data: [META_TEMPLATE] }), { status: 200 })
      }),
    )

    await POST()

    expect(templateInserts[0].waba_id).toBe('WABA-1')
    // A send on the new account counts the template as Marketing.
    const stored = { id: 'local-1', ...templateInserts[0] } as unknown as MessageTemplate
    const { row } = await resolveTemplateRow(
      rowsDb([stored]), 'acct-1', 'order_update', 'en_US', wabaId,
    )
    expect(templateSendCategory(row, 'en_US')).toBe('Marketing')
  })

  it('still syncs when the account holds duplicate rows for the same name and language', async () => {
    localTemplates = [{ id: 'newest' }, { id: 'older' }]

    const res = await POST()
    const body = await res.json()

    expect(body).toMatchObject({ success: true, updated: 1, errors: [] })
    expect(templateUpdates[0].id).toBe('newest')
  })
})

describe('an unexpected failure', () => {
  it('answers 500 without the error text', async () => {
    const { decrypt } = await import('@/lib/whatsapp/encryption')
    vi.mocked(decrypt).mockImplementationOnce(() => {
      throw new Error('internal detail')
    })

    const response = await POST()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('internal detail')
  })
})
