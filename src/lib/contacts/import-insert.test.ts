import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  importResultTitleKey,
  insertImportedContacts,
  type ImportRow,
} from './import-insert'

const refusal = { code: '23514', message: 'plan_limit_contacts', hint: 'plan_limit_contacts' }

const rows = (n: number): ImportRow[] =>
  Array.from({ length: n }, (_, i) => ({
    values: { phone: `+1555000${i}`, name: `c${i}` },
    tagNames: i === 0 ? ['vip'] : [],
  }))

/** `answer` is the error for the nth insert call (batch or single), or null. */
function fakeDb(answer: (call: number) => unknown) {
  const calls: number[] = []
  const insert = vi.fn((values: unknown) => {
    const size = Array.isArray(values) ? values.length : 1
    calls.push(size)
    const error = answer(calls.length)
    const ids = Array.from({ length: size }, (_, i) => ({ id: `id-${calls.length}-${i}` }))
    const result = Promise.resolve({ data: error ? null : ids, error })
    return {
      select: () =>
        Object.assign(result, {
          single: async () => ({ data: error ? null : ids[0], error }),
        }),
    }
  })
  return { calls, db: { from: () => ({ insert }) } as unknown as SupabaseClient }
}

describe('insertImportedContacts', () => {
  it('stops at the first limit refusal, with no retry row by row', async () => {
    const { db, calls } = fakeDb((call) => (call === 2 ? refusal : null))

    const outcome = await insertImportedContacts(db, rows(150), 'unknown')

    expect(calls).toEqual([50, 50])
    expect(outcome.imported).toBe(50)
    expect(outcome.failed).toBe(0)
    expect(outcome.limitError).toBe(refusal)
    expect(outcome.notImported).toBe(100)
    expect(outcome.tagAssignments).toEqual([{ contactId: 'id-1-0', tagNames: ['vip'] }])
  })

  it('stops a row by row retry at a limit refusal', async () => {
    const dupe = { code: '23505', message: 'duplicate key' }
    // The batch fails on a duplicate; the third single row hits the limit.
    const { db, calls } = fakeDb((call) => (call === 1 ? dupe : call === 4 ? refusal : null))

    const outcome = await insertImportedContacts(db, rows(60), 'unknown')

    expect(calls).toEqual([50, 1, 1, 1])
    expect(outcome.imported).toBe(2)
    expect(outcome.limitError).toBe(refusal)
    expect(outcome.notImported).toBe(58)
  })

  it('still retries row by row for other errors, counting duplicates and failures', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const dupe = { code: '23505', message: 'duplicate key' }
    const bad = { code: '22000', message: 'bad row' }
    const { db } = fakeDb((call) => (call === 1 || call === 2 ? dupe : call === 3 ? bad : null))

    const outcome = await insertImportedContacts(db, rows(3), 'unknown')

    expect(outcome).toMatchObject({
      imported: 1,
      skipped: 1,
      failed: 1,
      failedDetails: [{ phone: '+15550001', name: 'c1', reason: 'unknown' }],
      limitError: null,
      notImported: 0,
    })
  })
})

describe('importResultTitleKey', () => {
  it('does not call an import complete when the limit stopped it', () => {
    expect(importResultTitleKey("The plan's contact limit is reached.")).toBe('importStopped')
    expect(importResultTitleKey(null)).toBe('importComplete')
  })
})
