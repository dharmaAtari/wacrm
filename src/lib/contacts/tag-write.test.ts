import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { addContactTagIfAbsent, removeContactTag } from './tag-write';

interface FakeOptions {
  contact?: { id: string } | null;
  tag?: { id: string } | null;
  insertData?: { id: string } | null;
  insertError?: { code?: string; message: string } | null;
  deleteError?: { code?: string; message: string } | null;
}

function fakeDb(options: FakeOptions = {}): SupabaseClient {
  const contact =
    options.contact === undefined ? { id: 'contact-1' } : options.contact;
  const tag = options.tag === undefined ? { id: 'tag-1' } : options.tag;

  return {
    from(table: string) {
      const state = { operation: 'select' };
      const builder = {
        select() {
          return builder;
        },
        insert() {
          state.operation = 'insert';
          return builder;
        },
        delete() {
          state.operation = 'delete';
          return builder;
        },
        eq() {
          return builder;
        },
        then(resolve: (r: unknown) => unknown) {
          return resolve({ error: options.deleteError ?? null });
        },
        maybeSingle() {
          if (table === 'contacts')
            return Promise.resolve({ data: contact, error: null });
          if (table === 'tags')
            return Promise.resolve({ data: tag, error: null });
          if (table === 'contact_tags' && state.operation === 'insert') {
            return Promise.resolve({
              data:
                options.insertData === undefined
                  ? { id: 'join-1' }
                  : options.insertData,
              error: options.insertError ?? null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

const input = {
  accountId: 'account-1',
  contactId: '11111111-1111-4111-8111-111111111111',
  tagId: '22222222-2222-4222-8222-222222222222',
};

describe('addContactTagIfAbsent', () => {
  it('returns true only when the join row was inserted', async () => {
    await expect(addContactTagIfAbsent(fakeDb(), input)).resolves.toBe(true);
  });

  it('treats an error-free insert as successful even without a returned row', async () => {
    await expect(
      addContactTagIfAbsent(fakeDb({ insertData: null }), input)
    ).resolves.toBe(true);
  });

  it('treats a unique violation as an idempotent duplicate', async () => {
    const db = fakeDb({
      insertData: null,
      insertError: { code: '23505', message: 'duplicate key' },
    });
    await expect(addContactTagIfAbsent(db, input)).resolves.toBe(false);
  });

  it('refuses contacts and tags outside the account', async () => {
    await expect(
      addContactTagIfAbsent(fakeDb({ contact: null }), input)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      addContactTagIfAbsent(fakeDb({ tag: null }), input)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a non-UUID contact or tag id with 400 before querying', async () => {
    const db = {
      from: () => {
        throw new Error('should not query');
      },
    } as unknown as SupabaseClient;
    await expect(
      addContactTagIfAbsent(db, { ...input, tagId: 'not-a-uuid' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      addContactTagIfAbsent(db, { ...input, contactId: 'contact-1' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      removeContactTag(db, { ...input, tagId: "x'),(or" })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('surfaces non-duplicate insert failures', async () => {
    const db = fakeDb({
      insertData: null,
      insertError: { code: '42501', message: 'permission denied' },
    });
    await expect(addContactTagIfAbsent(db, input)).rejects.toThrow(
      'Failed to add contact tag.'
    );
  });
});

describe('a failed tag write', () => {
  it('does not name the database error', async () => {
    const db = fakeDb({
      insertData: null,
      insertError: { code: 'XX000', message: 'relation secret_table does not exist' },
    })

    const error = await addContactTagIfAbsent(db, input).catch((err: Error) => err)

    expect((error as Error).message).not.toContain('secret_table')
  })
})

describe('tag writes and the log', () => {
  const failure = { code: '23502', message: 'Failing row contains (secret value)' };

  it.each([
    ['add', () => addContactTagIfAbsent(fakeDb({ insertError: failure }), input)],
    ['remove', () => removeContactTag(fakeDb({ deleteError: failure }), input)],
  ])('logs only the code of a failed %s', async (_name, write) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(write()).rejects.toThrow();

    const logged = log.mock.calls.flat().join(' ');
    log.mockRestore();
    expect(logged).toContain('23502');
    expect(logged).not.toContain('secret value');
  });
});
