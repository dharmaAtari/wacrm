import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  finalizeBroadcastStatus,
  deliverBroadcast,
  BroadcastError,
} from './broadcast-core';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
const sendTemplate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: sendTemplate,
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

// The send gate asks through the service role; each answer is the next status.
const gate = vi.hoisted(() => ({
  statuses: ['active'] as (string | null)[],
  asked: 0,
}));
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    rpc: async () => {
      const status =
        gate.statuses[Math.min(gate.asked++, gate.statuses.length - 1)];
      return {
        data: {
          result: status === 'active' ? 'ok' : 'account_not_writable',
          status,
        },
        error: null,
      };
    },
  }),
}));
beforeEach(() => {
  gate.statuses = ['active'];
  gate.asked = 0;
});

const keptLock = async () => true;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { phone_number_id: 'pn-1', access_token: 'enc' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'contacts') {
        // Nobody has opted out.
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          not: () => Promise.resolve({ data: [], error: null }),
        };
        return chain;
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      // The quota has its own tests (broadcast-quota.test.ts).
      if (name === 'reserve_quota') {
        return Promise.resolve({ data: '2027-01-01', error: null });
      }
      if (name === 'release_quota') return Promise.resolve({ error: null });
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as SupabaseClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', contactId: 'c1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', contactId: 'c1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', contactId: 'c1', phone: '14155550123', params: [] },
    ]);
  });

  it('sends one params array per contact, even for a single-variable template', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    const args = calls.rpc[0].args as {
      p_contact_ids: string[];
      p_template_params: unknown;
    };
    expect(args.p_contact_ids).toEqual(['c1']);
    expect(args.p_template_params).toEqual([['Ann']]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status. Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: { update?: Record<string, unknown> },
) {
  return {
    from(table: string) {
      let status: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        then: (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({
            count: status === null ? total : (counts[status] ?? 0),
            error: null,
          }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(statusDb({ pending: 25 }, 1025, writes), 'acc-1', 'b-1');
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'acc-1',
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'acc-1',
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'acc-1',
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });

  it('only settles a broadcast that is still sending', async () => {
    // A suspension marks a running broadcast 'failed' mid-pass. The pass
    // finishing afterwards must not turn it back into 'sent'.
    const filters: unknown[][] = [];
    const db = {
      from(table: string) {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (column: string, value: unknown) => {
            if (table === 'broadcasts') filters.push([column, value]);
            return b;
          },
          update: () => b,
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: 0, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    await finalizeBroadcastStatus(db, 'acc-1', 'b-1');

    expect(filters).toEqual([['id', 'b-1'], ['account_id', 'acc-1'], ['status', 'sending']]);
  });
});

describe('deliverBroadcast — account status', () => {
  it('sends nothing for a suspended account and stops the campaign', async () => {
    const writes: { table: string; row: Record<string, unknown>; filters: unknown[][] }[] = [];
    const db = {
      from(table: string) {
        const filters: unknown[][] = [];
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (column: string, value: unknown) => (filters.push([column, value]), b),
          update: (row: Record<string, unknown>) => (writes.push({ table, row, filters }), b),
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: 0, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;
    sendTemplate.mockReset();
    sendTemplate.mockResolvedValue({ messageId: 'wamid.1' });
    gate.statuses = ['suspended'];

    await deliverBroadcast(db, {
      broadcastId: 'b-1',
      accountId: 'acc-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'token',
      templateRow: null,
      planned: [{ recipientRowId: 'r-1', contactId: 'c1', phone: '14155550123', params: [] }],
      rejected: 0,
    }, keptLock);

    expect(sendTemplate).not.toHaveBeenCalled();
    expect(writes).toEqual([
      {
        table: 'broadcasts',
        row: expect.objectContaining({ status: 'failed' }),
        filters: [['id', 'b-1'], ['account_id', 'acc-1'], ['status', 'sending']],
      },
    ]);
  });
});

describe('deliverBroadcast — status changes during a pass', () => {
  function runningDb(statuses: (string | null)[]) {
    const writes: { table: string; row: Record<string, unknown> }[] = [];
    gate.statuses = statuses;
    const db = {
      from(table: string) {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          update: (row: Record<string, unknown>) => (writes.push({ table, row }), b),
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: 0, error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;
    return { db, writes };
  }

  const plan = (count: number) => ({
    broadcastId: 'b-1',
    accountId: 'acc-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: 'pn-1',
    accessToken: 'token',
    templateRow: null,
    planned: Array.from({ length: count }, (_, i) => ({
      recipientRowId: `r-${i}`,
      contactId: `c-${i}`,
      phone: '14155550123',
      params: [],
    })),
    rejected: 0,
  });

  it.each([['suspended'], [null]])(
    'stops at the send the gate refuses, status %s',
    async (later) => {
      sendTemplate.mockReset();
      sendTemplate.mockResolvedValue({ messageId: 'wamid.1' });
      const { db, writes } = runningDb([
        ...Array<string>(30).fill('active'),
        later as string,
      ]);

      await deliverBroadcast(db, plan(60), keptLock);

      expect(sendTemplate).toHaveBeenCalledTimes(30);
      // The rest stay pending for a later resume; the campaign is stopped,
      // not settled.
      expect(writes.filter((w) => w.table === 'broadcast_recipients')).toHaveLength(30);
      expect(
        writes.filter((w) => w.table === 'broadcasts').map((w) => w.row.status),
      ).toEqual(['failed']);
    },
  );

  it('lost lease stops the pass', async () => {
    sendTemplate.mockReset();
    sendTemplate.mockResolvedValue({ messageId: 'wamid.1' });
    const { db, writes } = runningDb(['active']);
    const renew = vi.fn(async () => false);

    await deliverBroadcast(db, plan(60), renew);

    expect(renew).toHaveBeenCalledTimes(1);
    expect(sendTemplate).toHaveBeenCalledTimes(25);
    // The campaign belongs to whoever holds the lock now: not settled here.
    expect(writes.filter((w) => w.table === 'broadcasts')).toEqual([]);
  });

  it('renewed each step', async () => {
    sendTemplate.mockReset();
    sendTemplate.mockResolvedValue({ messageId: 'wamid.1' });
    const { db } = runningDb(['active']);
    const renew = vi.fn(async () => true);

    await deliverBroadcast(db, plan(60), renew);

    expect(renew).toHaveBeenCalledTimes(2);
    expect(sendTemplate).toHaveBeenCalledTimes(60);
  });
});
