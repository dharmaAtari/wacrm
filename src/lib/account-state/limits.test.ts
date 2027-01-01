import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { fakeLimitDb, limitError, otherCheckError } from './limit-db.test-helper'
import { planLimitCode, planLimitMessage, planLimitRefusal } from './limits'

const asDb = (db: unknown) => db as SupabaseClient

describe('planLimitCode', () => {
  it.each(['plan_limit_contacts', 'plan_limit_users', 'plan_limit_automations'])(
    'reads %s from the message or the hint',
    (code) => {
      expect(planLimitCode({ code: '23514', message: code })).toBe(code)
      expect(planLimitCode({ code: '23514', message: 'x', hint: code })).toBe(code)
    },
  )

  it.each([
    ['another check violation', otherCheckError],
    ['a unique violation', { code: '23505', message: 'duplicate key' }],
    ['no error', null],
    ['a string', 'plan_limit_users'],
  ])('is null for %s', (_name, error) => {
    expect(planLimitCode(error)).toBeNull()
  })
})

describe('planLimitRefusal', () => {
  it.each([
    ['plan_limit_contacts', 'max_contacts', { limit: 5, contacts: 5 }],
    ['plan_limit_users', 'max_users', { limit: 5, members: 5 }],
    ['plan_limit_automations', 'max_active_automations', { limit: 5, automations: 3, flows: 2 }],
  ])('gives %s with the limit and what is used', async (code, key, limits) => {
    const db = fakeLimitDb(limits)
    expect(await planLimitRefusal(asDb(db), 'acc-1', limitError(code))).toEqual({
      code,
      limit: 5,
      used: 5,
    })
    expect(db.rpcCalls).toEqual([
      { name: 'account_limit', args: { p_account_id: 'acc-1', p_key: key } },
    ])
    expect(db.calls.every((c) => c.column !== 'account_id' || c.value === 'acc-1')).toBe(true)
    expect(db.calls.some((c) => c.column === 'account_id')).toBe(true)
  })

  it('reads nothing for an unrelated error', async () => {
    const db = fakeLimitDb({ limit: 5 })
    expect(await planLimitRefusal(asDb(db), 'acc-1', otherCheckError)).toBeNull()
    expect(db.rpcCalls).toEqual([])
  })

  it('still refuses when the limit cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = {
      rpc: async () => {
        throw new Error('offline')
      },
    }
    const refusal = await planLimitRefusal(
      asDb(broken),
      'acc-1',
      limitError('plan_limit_users'),
    )
    expect(refusal).toEqual({ code: 'plan_limit_users', limit: null, used: null })
    expect(planLimitMessage(refusal!)).toMatch(/user/i)
  })
})

describe('planLimitMessage', () => {
  it.each(['plan_limit_contacts', 'plan_limit_users', 'plan_limit_automations'] as const)(
    'names the limit and the number for %s',
    (code) => {
      expect(planLimitMessage({ code, limit: 25, used: 25 })).toContain('25')
    },
  )
})
