import { beforeEach, describe, expect, it, vi } from 'vitest'

// Browsers may not insert into api_keys (084), so this route writes with the
// service role. The account and the creator must therefore come from the
// session, and the role check is the route's own.

const h = vi.hoisted(() => ({
  role: 'admin' as 'owner' | 'admin' | 'agent' | 'viewer',
  inserts: [] as Record<string, unknown>[],
  insertError: null as { code: string; message: string; hint?: string } | null,
}))

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>()
  const { hasMinRole } = await import('@/lib/auth/roles')
  return {
    ...actual,
    requireWritable: async (min: 'owner' | 'admin' | 'agent' | 'viewer') => {
      if (!hasMinRole(h.role, min)) throw new actual.ForbiddenError()
      return {
        accountId: 'acc-1',
        userId: 'user-1',
        role: h.role,
        // The session client has no INSERT on api_keys any more.
        supabase: {
          from: () => {
            throw new Error('the session client must not be used to insert')
          },
        },
      }
    },
  }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        h.inserts.push({ table, ...row })
        return {
          select: () => ({
            single: async () =>
              h.insertError
                ? { data: null, error: h.insertError }
                : { data: { id: 'key-1', name: row.name }, error: null },
          }),
        }
      },
    }),
  }),
}))

import { getT } from '@/lib/i18n/translate'
import { POST } from './route'

const post = (body: unknown) =>
  POST(
    new Request('http://localhost/api/account/api-keys', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  )

beforeEach(() => {
  h.role = 'admin'
  h.inserts = []
  h.insertError = null
})

describe('POST /api/account/api-keys', () => {
  it.each(['viewer', 'agent'] as const)('refuses the %s role and writes nothing', async (role) => {
    h.role = role

    const res = await post({ name: 'Key' })

    expect(res.status).toBe(403)
    expect(h.inserts).toEqual([])
  })

  it('takes the account and the creator from the session, never from the body', async () => {
    const res = await post({
      name: 'Key',
      account_id: 'other-account',
      created_by: 'other-user',
      key_hash: 'chosen',
    })

    expect(res.status).toBe(201)
    expect(h.inserts).toHaveLength(1)
    expect(h.inserts[0]).toMatchObject({
      table: 'api_keys',
      account_id: 'acc-1',
      created_by: 'user-1',
    })
    expect(h.inserts[0].key_hash).not.toBe('chosen')
  })

  it('answers 403 plan_feature_api on a plan without API access', async () => {
    h.insertError = {
      code: '23514',
      message: 'plan_feature_api',
      hint: 'plan_feature_api',
    }

    const res = await post({ name: 'Key' })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: getT('Api')('account.apiKeys.planNoApi'),
      code: 'plan_feature_api',
    })
  })

  it('answers a generic 500 for any other check violation', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.insertError = { code: '23514', message: 'violates check constraint "x"' }

    const res = await post({ name: 'Key' })

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: getT('Api')('account.apiKeys.createFailed'),
    })
    log.mockRestore()
  })
})
