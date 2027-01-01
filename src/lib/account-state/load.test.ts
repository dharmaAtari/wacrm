import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAccountState, writableAccountIds } from './load'

function db(result: { data: unknown; error: unknown } | Error) {
  const settle = () =>
    result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  const chain = {
    select: () => chain,
    eq: () => chain,
    in: () => settle(),
    maybeSingle: () => settle(),
  }
  return { from: () => chain } as unknown as SupabaseClient
}

describe('loadAccountState', () => {
  it('reports a suspended account as readable and not writable', async () => {
    const state = await loadAccountState(
      db({ data: { status: 'suspended' }, error: null }),
      'a',
    )
    expect(state).toEqual({ status: 'suspended', writable: false, readable: true })
  })

  it.each([
    ['a query error', { data: null, error: { code: 'XX000' } }],
    ['a missing account', { data: null, error: null }],
    ['a thrown request', new Error('offline')],
  ])('refuses on %s', async (_name, result) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadAccountState(db(result), 'a')).toEqual({
      status: null,
      writable: false,
      readable: false,
    })
  })
})

describe('writableAccountIds', () => {
  it('keeps only the accounts that may write', async () => {
    const data = [
      { id: 'a', status: 'active' },
      { id: 'b', status: 'suspended' },
    ]
    expect(await writableAccountIds(db({ data, error: null }), ['a', 'b', 'c'])).toEqual(['a'])
  })

  it('keeps none when the states cannot be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = db({ data: null, error: { code: 'XX000' } })
    expect(await writableAccountIds(failed, ['a'])).toEqual([])
  })
})
