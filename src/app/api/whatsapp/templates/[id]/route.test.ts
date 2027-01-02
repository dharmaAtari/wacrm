import { beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Regression coverage for GHSA-m4fx-g6pr-hrw8 (Fgito WACRM-002 / Fgito WACRM-003), the
// last surface named by GHSA-hxp9-37p2-rvxv.
//
// Both handlers reach Meta before they write anything locally, so the
// admin-only message_templates_update / _delete RLS policies were never the
// gate they looked like: a viewer or agent got the remote edit or delete
// through and only the local mirror bounced. Nothing un-edits a template on
// Meta, so the role has to be checked before the outbound call.
//
// `requireRole` is the real implementation here — only the profile row it
// reads is mocked — so these tests exercise the actual role comparison.
// ---------------------------------------------------------------------------

/** Role `requireRole` reads off the caller's profile row. */
let callerRole = 'admin'

const TEMPLATE = {
  id: '3f1c9d2e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  name: 'order_update',
  status: 'APPROVED',
  category: 'Marketing',
  meta_template_id: 'meta-1',
  language: 'en_US',
}

let templateRow: Record<string, unknown> = TEMPLATE
/** Makes the local update or delete fail. */
let writeError: { code: string; message: string } | null = null

/** Local writes the route managed to land. */
const templateUpdates: Record<string, unknown>[] = []
let templateDeletes = 0

// A signed-in browser role may not update templates (migration 089).
const DENIED = { code: '42501', message: 'permission denied for table message_templates' }
const updateFilters: [string, unknown][][] = []

function makeSupabaseMock(serviceRole = false) {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme', status: 'active' }, error: null }
        case 'message_templates':
          return { data: templateRow, error: null }
        case 'whatsapp_config':
          return {
            data: {
              id: 'cfg-1',
              account_id: 'acct-1',
              phone_number_id: 'PNID-1',
              waba_id: 'WABA-1',
              access_token: 'enc-token',
            },
            error: null,
          }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    let wrote = false
    for (const m of ['select', 'in', 'order', 'limit']) b[m] = vi.fn(chain)
    let updating = false
    const filters: [string, unknown][] = []
    b.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value])
      return b
    })
    b.update = vi.fn((patch: Record<string, unknown>) => {
      wrote = true
      updating = true
      if (table === 'message_templates' && serviceRole) {
        templateUpdates.push(patch)
        updateFilters.push(filters)
      }
      return b
    })
    b.delete = vi.fn(() => {
      wrote = true
      if (table === 'message_templates') templateDeletes += 1
      return b
    })
    const outcome = () => {
      if (updating && !serviceRole) return { data: null, error: DENIED }
      return wrote && writeError ? { data: null, error: writeError } : result()
    }
    b.single = vi.fn(async () => outcome())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve(outcome())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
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
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

const meta = vi.hoisted(() => ({
  editMessageTemplate: vi.fn(async () => ({ success: true })),
  deleteMessageTemplate: vi.fn(async () => ({})),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: vi.fn(async () => undefined),
}))

import { PATCH, DELETE } from './route'
import { templateSendCategory } from '@/lib/whatsapp/template-send-category'
import type { MessageTemplate } from '@/types'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const params = Promise.resolve({ id: TEMPLATE.id })

function patchTemplate(overrides: Record<string, unknown> = {}) {
  return PATCH(
    new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update',
        category: 'Marketing',
        language: 'en_US',
        body_text: 'Rewritten by an unprivileged member',
        ...overrides,
      }),
    }),
    { params },
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  templateUpdates.length = 0
  updateFilters.length = 0
  templateDeletes = 0
  callerRole = 'admin'
  templateRow = TEMPLATE
  writeError = null
  supabaseMock = makeSupabaseMock()
  adminMock = makeSupabaseMock(true)
  meta.editMessageTemplate.mockClear()
  meta.deleteMessageTemplate.mockClear()
})

describe('template lifecycle role gate (GHSA-m4fx-g6pr-hrw8)', () => {
  for (const role of ['viewer', 'agent']) {
    it(`refuses PATCH for a ${role} before calling Meta`, async () => {
      callerRole = role
      const res = await patchTemplate()
      expect(res.status).toBe(403)
      expect(meta.editMessageTemplate).not.toHaveBeenCalled()
      expect(templateUpdates).toHaveLength(0)
    })

    it(`refuses DELETE for a ${role} before calling Meta`, async () => {
      callerRole = role
      const res = await DELETE(new Request('http://localhost/t'), { params })
      expect(res.status).toBe(403)
      expect(meta.deleteMessageTemplate).not.toHaveBeenCalled()
      expect(templateDeletes).toBe(0)
    })
  }

  it('still lets an admin edit and delete', async () => {
    const patched = await patchTemplate()
    expect(patched.status).toBe(200)
    expect(meta.editMessageTemplate).toHaveBeenCalledTimes(1)

    const deleted = await DELETE(new Request('http://localhost/t'), { params })
    expect(deleted.status).toBe(200)
    expect(meta.deleteMessageTemplate).toHaveBeenCalledTimes(1)
  })
})

describe('template lifecycle rate limit', () => {
  it('answers 429 before calling Meta once the per-user budget is spent', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await DELETE(new Request('http://localhost/t'), { params })
      expect(res.status).toBe(200)
    }
    meta.deleteMessageTemplate.mockClear()

    const limited = await DELETE(new Request('http://localhost/t'), { params })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(meta.deleteMessageTemplate).not.toHaveBeenCalled()
  })
})

describe('PATCH category changes', () => {
  it('refuses to change the category of an approved template before calling Meta', async () => {
    const res = await patchTemplate({ category: 'Utility' })

    expect(res.status).toBe(400)
    expect(meta.editMessageTemplate).not.toHaveBeenCalled()
    expect(templateUpdates).toHaveLength(0)
  })

  it('sends the new category to Meta for a rejected template', async () => {
    templateRow = { ...TEMPLATE, status: 'REJECTED' }

    const res = await patchTemplate({ category: 'Utility' })

    expect(res.status).toBe(200)
    expect(meta.editMessageTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ metaTemplateId: 'meta-1', category: 'UTILITY' }),
    )
    // Meta has not said it agrees: sync or the webhook will.
    expect(templateUpdates[0]).toMatchObject({ category: 'Marketing', status: 'PENDING' })
    // Only a sync, a submission or a category event names the account.
    expect(templateUpdates[0]).not.toHaveProperty('waba_id')
    expect(updateFilters[0]).toContainEqual(['account_id', 'acct-1'])
  })

  it('still counts a rejected Marketing template edited to Utility as Marketing', async () => {
    templateRow = { ...TEMPLATE, status: 'REJECTED' }

    await patchTemplate({ category: 'Utility' })

    const saved = { ...templateRow, ...templateUpdates[0] } as unknown as MessageTemplate
    expect(templateSendCategory(saved, 'en_US')).toBe('Marketing')
  })

  it('leaves the stored category alone when it did not change', async () => {
    await patchTemplate()

    expect(templateUpdates[0]).not.toHaveProperty('category')
    expect(templateUpdates[0]).toMatchObject({ status: 'PENDING' })
  })

  it('leaves the category out of the Meta edit when it did not change', async () => {
    const res = await patchTemplate()

    expect(res.status).toBe(200)
    expect(meta.editMessageTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ category: undefined }),
    )
  })
})

describe('an edit Meta does not accept', () => {
  it.each([
    ['answers success: false', async () => ({ success: false })],
    [
      'throws',
      async () => {
        throw new Error('Meta said no')
      },
    ],
  ])('saves only the failure, for the caller account, when Meta %s', async (_name, answer) => {
    templateRow = { ...TEMPLATE, status: 'REJECTED' }
    meta.editMessageTemplate.mockImplementationOnce(answer)

    const res = await patchTemplate({ category: 'Utility' })

    expect(res.status).toBe(502)
    expect(templateUpdates).toHaveLength(1)
    expect(Object.keys(templateUpdates[0]).sort()).toEqual([
      'last_submitted_at',
      'submission_error',
    ])
    expect(updateFilters[0]).toContainEqual(['account_id', 'acct-1'])
  })
})

describe('an unexpected failure', () => {
  it.each([
    ['PATCH', () => patchTemplate()],
    [
      'DELETE',
      () => DELETE(new Request('http://localhost/', { method: 'DELETE' }), { params }),
    ],
  ])('%s answers 500 without the error text', async (_, call) => {
    callerRole = 'admin'
    templateRow = TEMPLATE
    __resetRateLimitForTests()
    const { decrypt } = await import('@/lib/whatsapp/encryption')
    vi.mocked(decrypt).mockImplementationOnce(() => {
      throw new Error('internal detail')
    })

    const response = await call()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('internal detail')
  })
})

describe('a failed local write', () => {
  it.each([
    ['edit', () => patchTemplate()],
    ['delete', () => DELETE(new Request('http://localhost/t'), { params })],
  ])('logs only the code of a failed %s', async (_name, run) => {
    writeError = { code: '23502', message: 'Failing row contains (secret body)' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run()

    const logged = log.mock.calls.flat().join(' ')
    log.mockRestore()
    expect(res.status).toBe(500)
    expect(logged).toContain('23502')
    expect(logged).not.toContain('secret body')
  })
})
