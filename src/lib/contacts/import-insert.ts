// ============================================================
// The inserts of a CSV contact import.
//
// A batch that fails is retried row by row, so one bad or
// duplicate row does not sink it. The plan's contact limit is
// different: no later row can fit, so the import stops there and
// keeps what was already saved (decision 0006).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { planLimitCode } from '@/lib/account-state/limit-messages'
import type { ContactTagAssignment } from './resolve-import-tags'
import { isUniqueViolation } from './dedupe'

const CHUNK_SIZE = 50

export interface ImportRow {
  values: { phone: string; name: string | null } & Record<string, unknown>
  tagNames: string[]
}

export interface ImportOutcome {
  imported: number
  skipped: number
  failed: number
  failedDetails: { phone: string; name?: string; reason: string }[]
  tagAssignments: ContactTagAssignment[]
  /** The refusal that stopped the import, and how many rows it left out. */
  limitError: unknown
  notImported: number
}

export async function insertImportedContacts(
  db: SupabaseClient,
  rows: ImportRow[],
  /** Shown for a row that fails; the database's own text is never shown. */
  failureReason: string,
): Promise<ImportOutcome> {
  const outcome: ImportOutcome = {
    imported: 0,
    skipped: 0,
    failed: 0,
    failedDetails: [],
    tagAssignments: [],
    limitError: null,
    notImported: 0,
  }
  const saved = (row: ImportRow, contactId: string) => {
    outcome.imported++
    if (row.tagNames.length > 0) {
      outcome.tagAssignments.push({ contactId, tagNames: row.tagNames })
    }
  }
  const stop = (error: unknown, from: number) => {
    outcome.limitError = error
    outcome.notImported = rows.length - from
    return outcome
  }

  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE)
    const { data, error } = await db
      .from('contacts')
      .insert(chunk.map((row) => row.values))
      .select('id')

    if (!error) {
      // A single INSERT returns its rows in the order given.
      ;(data ?? []).forEach((inserted, j) => saved(chunk[j], inserted.id))
      continue
    }
    if (planLimitCode(error)) return stop(error, i)

    for (const [j, row] of chunk.entries()) {
      const single = await db.from('contacts').insert(row.values).select('id').single()

      if (!single.error && single.data) {
        saved(row, single.data.id)
      } else if (isUniqueViolation(single.error)) {
        outcome.skipped++
      } else if (planLimitCode(single.error)) {
        return stop(single.error, i + j)
      } else {
        outcome.failed++
        console.error('[contacts import] insert failed:', single.error?.code)
        outcome.failedDetails.push({
          phone: row.values.phone,
          name: row.values.name ?? undefined,
          reason: failureReason,
        })
      }
    }
  }
  return outcome
}

/** The heading of the result: an import the limit stopped is not complete. */
export function importResultTitleKey(
  limitMessage: string | null,
): 'importStopped' | 'importComplete' {
  return limitMessage ? 'importStopped' : 'importComplete'
}
