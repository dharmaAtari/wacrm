import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { UserFacingError } from '@/lib/errors'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { templateSendCategory } from '@/lib/whatsapp/template-send-category'

type Write = {
  kind: 'insert' | 'update'
  row: Record<string, unknown>
  filters: [string, string, unknown][]
}

const writes: Write[] = []
let existingTemplate: Record<string, unknown> | null = null
let wabaId = 'waba-1'
/** Makes the local save fail. */
let saveError: { code: string; message: string } | null = null

// A signed-in browser role may not write templates (migration 089), so the
// caller's own client refuses and only the service-role one saves.
const DENIED = { code: '42501', message: 'permission denied for table message_templates' }

function makeSupabaseMock(serviceRole = false) {
  function builder(table: string) {
    let write: Write | null = null
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme', status: 'active' }, error: null }
        case 'whatsapp_config':
          return { data: { waba_id: wabaId, access_token: 'enc' }, error: null }
        case 'message_templates':
          return write
            ? { data: { id: 'tpl-1', ...write.row }, error: null }
            : { data: existingTemplate, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    for (const op of ['eq', 'is']) {
      b[op] = vi.fn((column: string, value: unknown) => {
        write?.filters.push([op, column, value])
        return b
      })
    }
    for (const kind of ['insert', 'update'] as const) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        write = { kind, row, filters: [] }
        writes.push(write)
        return b
      })
    }
    b.single = vi.fn(async () => {
      if (write && !serviceRole) return { data: null, error: DENIED }
      return write && saveError ? { data: null, error: saveError } : result()
    })
    b.maybeSingle = vi.fn(async () => result())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })),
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

const submitMessageTemplate = vi.fn()

vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: (...args: unknown[]) => submitMessageTemplate(...args),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'token'),
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function submit() {
  return POST(
    new Request('http://localhost/api/whatsapp/templates/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update',
        category: 'Utility',
        language: 'en_US',
        body_text: 'Your order shipped.',
      }),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  writes.length = 0
  existingTemplate = null
  wabaId = 'waba-1'
  saveError = null
  submitMessageTemplate.mockReset()
  supabaseMock = makeSupabaseMock()
  adminMock = makeSupabaseMock(true)
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/whatsapp/templates/submit', () => {
  it('inserts a new template with the caller as author', async () => {
    const res = await submit()

    expect(res.status).toBe(200)
    expect(writes).toHaveLength(1)
    expect(writes[0].kind).toBe('insert')
    expect(writes[0].row).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'order_update',
      language: 'en_US',
    })
  })

  it('saves category, status and Meta id for the session account', async () => {
    const res = await submit()

    expect(res.status).toBe(200)
    expect(writes[0].row).toMatchObject({
      account_id: 'acct-1',
      category: 'Utility',
      status: 'PENDING',
      meta_template_id: expect.stringMatching(/^dry-run-/),
    })
  })

  it('stores the category Meta answers with, not the one asked for', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    submitMessageTemplate.mockResolvedValue({ id: 'meta-7', status: 'PENDING', category: 'MARKETING' })

    const res = await submit()

    expect(res.status).toBe(200)
    expect(writes[0].row).toMatchObject({ category: 'Marketing', meta_template_id: 'meta-7' })
  })

  it('stores the account it submitted to, even when the config changes meanwhile', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    submitMessageTemplate.mockImplementation(async () => {
      wabaId = 'waba-2'
      return { id: 'meta-7', status: 'PENDING', category: 'UTILITY' }
    })

    await submit()

    expect(submitMessageTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ wabaId: 'waba-1' }),
    )
    expect(writes[0].row).toMatchObject({ waba_id: 'waba-1', category: 'Utility' })
    // A send on the new account counts the template as Marketing.
    const query = {
      select: () => query,
      eq: () => query,
      then: (resolve: (r: unknown) => unknown) => resolve({ data: [{ id: 'tpl-1', ...writes[0].row }] }),
    }
    const { row } = await resolveTemplateRow(
      { from: () => query } as unknown as SupabaseClient,
      'acct-1', 'order_update', 'en_US', wabaId,
    )
    expect(templateSendCategory(row, 'en_US')).toBe('Marketing')
  })

  it('names no account for a dry run, which is therefore charged as Marketing', async () => {
    await submit()

    expect(writes[0].row.waba_id).toBeNull()
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      then: (resolve: (r: unknown) => unknown) => resolve({ data: [{ id: 'tpl-1', ...writes[0].row }] }),
    }
    const { row } = await resolveTemplateRow(
      { from: () => query } as unknown as SupabaseClient,
      'acct-1', 'order_update', 'en_US', wabaId,
    )
    expect(templateSendCategory(row, 'en_US')).toBe('Marketing')
  })

  it('stores Marketing when Meta answers with no category', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    submitMessageTemplate.mockResolvedValue({ id: 'meta-7', status: 'PENDING' })

    await submit()

    expect(writes[0].row).toMatchObject({ category: 'Marketing', waba_id: 'waba-1' })
  })

  it('refuses to create a template whose name and language already exist linked to Meta', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    existingTemplate = { id: 'tpl-teammate', status: 'APPROVED', meta_template_id: 'meta-9' }

    const res = await submit()

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toContain('order_update')
    expect(submitMessageTemplate).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('refuses a create over a non-draft row even without a Meta id', async () => {
    existingTemplate = { id: 'tpl-2', status: 'PENDING', meta_template_id: null }

    const res = await submit()

    expect(res.status).toBe(409)
    expect(writes).toHaveLength(0)
  })

  it('re-submits an unsubmitted draft in place without rewriting its author', async () => {
    existingTemplate = { id: 'tpl-draft', status: 'DRAFT', meta_template_id: null }

    const res = await submit()

    expect(res.status).toBe(200)
    expect(writes).toHaveLength(1)
    expect(writes[0].kind).toBe('update')
    expect(writes[0].row).not.toHaveProperty('user_id')
    expect(writes[0].row).toMatchObject({ status: 'PENDING' })
    expect(writes[0].filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'tpl-draft'],
        ['eq', 'account_id', 'acct-1'],
        ['is', 'meta_template_id', null],
      ]),
    )
  })

  it('records a Meta rejection on the existing draft only while it is still unlinked', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    existingTemplate = { id: 'tpl-draft', status: 'DRAFT', meta_template_id: null }
    submitMessageTemplate.mockRejectedValue(new UserFacingError('Meta said no'))

    const res = await submit()

    expect(res.status).toBe(502)
    expect(writes).toHaveLength(1)
    expect(writes[0].kind).toBe('update')
    expect(writes[0].row).toMatchObject({
      status: 'DRAFT',
      meta_template_id: null,
      submission_error: 'Meta said no',
      waba_id: null,
    })
    expect(writes[0].row).not.toHaveProperty('user_id')
    expect(writes[0].filters).toContainEqual(['is', 'meta_template_id', null])
  })

  it('records a Meta rejection of a brand-new template as an inserted draft', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    submitMessageTemplate.mockRejectedValue(new UserFacingError('Meta said no'))

    const res = await submit()

    expect(res.status).toBe(502)
    expect(writes).toHaveLength(1)
    expect(writes[0].kind).toBe('insert')
    expect(writes[0].row).toMatchObject({ status: 'DRAFT', user_id: 'user-1' })
  })
})

describe('an unexpected failure', () => {
  it('answers 500 without the error text', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    const { decrypt } = await import('@/lib/whatsapp/encryption')
    vi.mocked(decrypt).mockImplementationOnce(() => {
      throw new Error('internal detail')
    })

    const response = await submit()

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('internal detail')
  })
})

describe('a failed local save', () => {
  it('logs only the code', async () => {
    saveError = { code: '23502', message: 'Failing row contains (secret body)' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await submit()

    const logged = log.mock.calls.flat().join(' ')
    log.mockRestore()
    expect(res.status).toBe(500)
    expect(logged).toContain('23502')
    expect(logged).not.toContain('secret body')
  })
})
