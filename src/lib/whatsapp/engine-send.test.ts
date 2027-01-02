import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { UserFacingError } from '@/lib/errors'

import { persistBotMessage, sendWithPhoneVariants } from './engine-send'

type Row = Record<string, unknown>

interface Query {
  table: string
  type: string
  payload?: Row
  filters: [string, unknown][]
}

/** Records every query; `rows` is what a select of a table answers. */
function fakeDb(rows: Record<string, Row[]> = {}) {
  const queries: Query[] = []
  const db = {
    from(table: string) {
      const query: Query = { table, type: 'select', filters: [] }
      queries.push(query)
      const write = (type: string) => (payload?: Row) => {
        query.type = type
        query.payload = payload
        return b
      }
      const filter = (column: string, value: unknown) => {
        query.filters.push([column, value])
        return b
      }
      const b: Record<string, unknown> = {
        select: () => b,
        insert: write('insert'),
        update: write('update'),
        delete: write('delete'),
        eq: filter,
        in: filter,
        then: (resolve: (r: { data: Row[]; error: null }) => unknown) =>
          resolve({ data: query.type === 'insert' ? [] : (rows[table] ?? []), error: null }),
      }
      return b
    },
  }
  return { db: db as unknown as SupabaseClient, queries }
}

describe('persistBotMessage', () => {
  it('applies a delivery status that arrived before the message was saved', async () => {
    const { db, queries } = fakeDb({
      pending_message_statuses: [{ status: 'delivered' }],
      messages: [{ id: 'm-1', conversation_id: 'cv-1', status: 'sent' }],
    })

    await persistBotMessage(db, {
      accountId: 'acct-1',
      conversationId: 'cv-1',
      row: { message_id: 'wamid.1', status: 'sent' },
      lastMessageText: 'hi',
    })

    const inserted = queries.findIndex((q) => q.table === 'messages' && q.type === 'insert')
    const applied = queries.findIndex((q) => q.table === 'messages' && q.type === 'update')
    expect(applied).toBeGreaterThan(inserted)
    expect(queries[applied].payload).toEqual({ status: 'delivered' })
    expect(
      queries.find((q) => q.table === 'pending_message_statuses')?.filters,
    ).toContainEqual(['account_id', 'acct-1'])
  })
})

describe('sendWithPhoneVariants', () => {
  it('saves the working form of the number inside the account only', async () => {
    const { db, queries } = fakeDb()
    let tries = 0

    await sendWithPhoneVariants(
      db,
      {
        accountId: 'acct-1',
        contact: { id: 'ct-1', phone: '15551234567', wa_user_id: null },
        sendTarget: { target: '15551234567', isPhone: true },
      },
      async () => {
        if (tries++ === 0) {
          throw new UserFacingError('(#131030) Recipient phone number not in allowed list')
        }
        return 'wamid.1'
      },
    )

    expect(queries).toHaveLength(1)
    expect(queries[0].filters).toEqual([
      ['id', 'ct-1'],
      ['account_id', 'acct-1'],
    ])
  })
})
