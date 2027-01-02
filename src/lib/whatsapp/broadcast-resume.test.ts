import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError, deliverBroadcast } from './broadcast-core';
import {
  claimBroadcastDelivery,
  planBroadcastResume,
  releaseBroadcastDelivery,
  renewBroadcastDelivery,
  RESUME_MAX_PER_REQUEST,
  RESUME_MAX_SCAN_PAGES,
} from './broadcast-resume';
import { OPTED_OUT_ERROR, UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry';
import { MetaUnknownDeliveryError } from '@/lib/errors';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `decrypted:${v}`,
}));

const sendTemplate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTemplateMessage: sendTemplate,
}));

// The send gate: every message is allowed here.
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    rpc: async () => ({ data: { result: 'ok' }, error: null }),
  }),
}));

let lastPlanFx: { config?: unknown } | null = null;
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    const b: Record<string, unknown> = {};
    b.from = () => b;
    b.select = () => b;
    b.eq = () => b;
    b.single = async () => ({
      data: lastPlanFx?.config === undefined ? null : lastPlanFx?.config,
      error: null,
    });
    return b;
  },
}));

// ============================================================
// Claim / release — the mutex that stops a double-send.
// ============================================================

interface ClaimCall {
  update: Record<string, unknown>;
  filters: Record<string, unknown>;
  or?: string;
}

function claimDb(returnedRows: unknown[], calls: ClaimCall[]): SupabaseClient {
  return {
    from() {
      const call: ClaimCall = { update: {}, filters: {} };
      const b: Record<string, unknown> = {
        update: (row: Record<string, unknown>) => {
          call.update = row;
          calls.push(call);
          return b;
        },
        eq: (col: string, val: unknown) => {
          call.filters[col] = val;
          return b;
        },
        or: (expr: string) => {
          call.or = expr;
          return b;
        },
        select: async () => ({ data: returnedRows, error: null }),
        then: (resolve: (r: { error: null }) => unknown) =>
          resolve({ error: null }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('claimBroadcastDelivery', () => {
  it('claims when the conditional UPDATE matched a row', async () => {
    const calls: ClaimCall[] = [];
    const ok = await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );

    expect(ok).toEqual({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      heldAt: '2026-08-11T12:00:00.000Z',
    });
    expect(calls[0].filters).toEqual({ id: 'bc-1', account_id: 'acct-1' });
    expect(calls[0].update.delivery_locked_at).toBe(
      '2026-08-11T12:00:00.000Z',
    );
  });

  it('refuses when another pass already holds the lock', async () => {
    // The UPDATE's WHERE didn't match — someone else got there first.
    const ok = await claimBroadcastDelivery(
      claimDb([], []),
      'acct-1',
      'bc-1',
    );
    expect(ok).toBeNull();
  });

  it('treats a lock older than the staleness window as abandoned', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    // 30 minutes before "now" — a pass whose process died is recoverable
    // without touching the database by hand.
    expect(calls[0].or).toBe(
      'and(or(delivery_locked_at.is.null,delivery_locked_at.lt.2026-08-11T11:30:00.000Z),or(delivery_lease_until.is.null,delivery_lease_until.lt.2026-08-11T12:00:00.000Z))',
    );
  });

  it('waits out a live wizard send and revokes its lease when taking over', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    expect(calls[0].or).toContain('delivery_lease_until.lt.2026-08-11T12:00:00.000Z');
    expect(calls[0].update.delivery_lease_until).toBeNull();
  });

  it('is scoped to the account, so another tenant cannot claim it', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(claimDb([], calls), 'acct-9', 'bc-1');
    expect(calls[0].filters.account_id).toBe('acct-9');
  });
});

/** One broadcasts row that honours the filters of an UPDATE. */
function lockDb() {
  const row: Record<string, unknown> = {
    id: 'bc-1',
    account_id: 'acct-1',
    delivery_locked_at: null,
    delivery_lease_until: null,
  };
  const db = {
    from(table: string) {
      let patch: Record<string, unknown> | null = null;
      const wanted: [string, unknown][] = [];
      const run = () => {
        const hit =
          table === 'broadcasts' && wanted.every(([c, v]) => row[c] === v);
        if (hit && patch) Object.assign(row, patch);
        return { data: hit ? [{ id: row.id }] : [], count: 0, error: null };
      };
      const b: Record<string, unknown> = {
        update: (p: Record<string, unknown>) => ((patch = p), b),
        eq: (c: string, v: unknown) => (wanted.push([c, v]), b),
        is: (c: string, v: unknown) => (wanted.push([c, v]), b),
        or: () => b,
        select: () => b,
        maybeSingle: async () => ({ data: { status: 'active' }, error: null }),
        then: (resolve: (r: unknown) => unknown) => resolve(run()),
      };
      return b;
    },
  } as unknown as SupabaseClient;
  return { db, row };
}

const claimedAt = new Date('2026-08-11T12:00:00.000Z');

describe('renewBroadcastDelivery', () => {
  it('moves the lock forward while this pass holds it', async () => {
    const { db, row } = lockDb();
    const lock = await claimBroadcastDelivery(db, 'acct-1', 'bc-1', claimedAt);

    const first = new Date('2026-08-11T12:10:00.000Z');
    expect(await renewBroadcastDelivery(db, lock!, first)).toBe(true);
    expect(row.delivery_locked_at).toBe(first.toISOString());
    const second = new Date('2026-08-11T12:20:00.000Z');
    expect(await renewBroadcastDelivery(db, lock!, second)).toBe(true);
    expect(row.delivery_locked_at).toBe(second.toISOString());
  });

  it('is refused once the dashboard wizard holds a lease', async () => {
    const { db, row } = lockDb();
    const lock = await claimBroadcastDelivery(db, 'acct-1', 'bc-1', claimedAt);
    row.delivery_lease_until = '2026-08-11T13:00:00.000Z';

    expect(await renewBroadcastDelivery(db, lock!)).toBe(false);
    expect(row.delivery_locked_at).toBe(claimedAt.toISOString());
  });

  it('is refused when the database cannot answer', async () => {
    const b: Record<string, unknown> = {
      from: () => b,
      update: () => b,
      eq: () => b,
      is: () => b,
      select: async () => ({ data: null, error: { code: '57014' } }),
    };

    expect(
      await renewBroadcastDelivery(b as unknown as SupabaseClient, {
        accountId: 'acct-1',
        broadcastId: 'bc-1',
        heldAt: claimedAt.toISOString(),
      }),
    ).toBe(false);
  });
});

describe('releaseBroadcastDelivery', () => {
  it('clears its own lock', async () => {
    const { db, row } = lockDb();
    const lock = await claimBroadcastDelivery(db, 'acct-1', 'bc-1', claimedAt);

    await releaseBroadcastDelivery(db, lock!);

    expect(row.delivery_locked_at).toBeNull();
  });

  it("release leaves another owner's lease", async () => {
    const { db, row } = lockDb();
    const lock = await claimBroadcastDelivery(db, 'acct-1', 'bc-1', claimedAt);
    const theirs = '2026-08-11T12:31:00.000Z';
    sendTemplate.mockReset().mockImplementation(async () => {
      row.delivery_locked_at = theirs;
      return { messageId: 'wamid.1' };
    });

    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-1',
        accountId: 'acct-1',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: 'pn-1',
        accessToken: 'token',
        templateRow: null,
        planned: Array.from({ length: 30 }, (_, i) => ({
          recipientRowId: `r-${i}`,
          contactId: `c-${i}`,
          phone: '14155550123',
          params: [],
        })),
        rejected: 0,
      },
      () => renewBroadcastDelivery(db, lock!),
    );
    await releaseBroadcastDelivery(db, lock!);

    expect(sendTemplate).toHaveBeenCalledTimes(25);
    expect(row.delivery_locked_at).toBe(theirs);
  });
});

// ============================================================
// Planning — which recipients a pass picks up, and with what params.
// ============================================================

interface PlanFixture {
  broadcast?: Record<string, unknown> | null;
  recipients?: Record<string, unknown>[];
  recipientCount?: number;
  config?: Record<string, unknown> | null;
  templates?: Record<string, unknown>[];
}

interface PlanWrites {
  statusFilter?: unknown;
  orFilter?: string;
  failedIds?: unknown;
  failedIdBatches?: unknown[];
  failedUpdate?: Record<string, unknown>;
  recipientUpdate?: Record<string, unknown>;
  ranges?: [number, number][];
}

const SKIPPED_FILTER =
  `error_message.is.null,error_message.not.in.(${UNKNOWN_DELIVERY_ERROR},${OPTED_OUT_ERROR})`;

function planDb(fx: PlanFixture, writes: PlanWrites = {}): SupabaseClient {
  lastPlanFx = fx;
  return {
    from(table: string) {
      let range: [number, number] | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        order: () => b,
        // The one `or` filter here drops recipients of unknown delivery.
        or: (expr: string) => {
          writes.orFilter = expr;
          return b;
        },
        range: (from: number, to: number) => {
          range = [from, to];
          writes.ranges = [...(writes.ranges ?? []), range];
          return b;
        },
        in: (col: string, vals: unknown) => {
          if (col === 'status') writes.statusFilter = vals;
          if (col === 'id') {
            writes.failedIds = vals;
            writes.failedIdBatches = [...(writes.failedIdBatches ?? []), vals];
          }
          return b;
        },
        update: (row: Record<string, unknown>) => {
          writes.failedUpdate = row;
          if (table === 'broadcast_recipients') writes.recipientUpdate = row;
          return b;
        },
        maybeSingle: async () => ({
          data: fx.broadcast === undefined ? null : fx.broadcast,
          error: null,
        }),
        single: async () => ({
          data: fx.config === undefined ? null : fx.config,
          error: null,
        }),
        then: (
          resolve: (r: { data: unknown[]; count?: number; error: null }) => unknown,
        ) => {
          if (table === 'broadcast_recipients') {
            const all = (fx.recipients ?? []).filter(
              (r) =>
                writes.orFilter !== SKIPPED_FILTER ||
                (r.error_message !== UNKNOWN_DELIVERY_ERROR &&
                  r.error_message !== OPTED_OUT_ERROR),
            );
            return resolve({
              data: range ? all.slice(range[0], range[1] + 1) : all,
              count: fx.recipientCount ?? all.length,
              error: null,
            });
          }
          if (table === 'message_templates') {
            return resolve({ data: fx.templates ?? [], error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

const BROADCAST = {
  id: 'bc-1',
  template_name: 'order_update',
  template_language: 'en_US',
};

const CONFIG = { phone_number_id: 'pn-1', access_token: 'tok' };

function recipient(
  id: string,
  phone: string | null,
  params: unknown = ['A123'],
) {
  return {
    id,
    contact_id: `c-${id}`,
    template_params: params,
    contact: phone ? { phone } : null,
  };
}

describe('planBroadcastResume', () => {
  it('plans the outstanding recipients with their frozen params', async () => {
    const writes: PlanWrites = {};
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567', ['A123', 'Friday']),
            recipient('r2', '+15559876543', ['B456', 'Monday']),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    expect(writes.statusFilter).toEqual(['pending']);
    // Phones are stored sanitized (no leading '+'), same as the shape
    // createBroadcast plans — deliverBroadcast feeds them to
    // phoneVariants from here.
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r1',
        contactId: 'c-r1',
        phone: '15551234567',
        params: ['A123', 'Friday'],
      },
      {
        recipientRowId: 'r2',
        contactId: 'c-r2',
        phone: '15559876543',
        params: ['B456', 'Monday'],
      },
    ]);
    expect(plan.accessToken).toBe('decrypted:tok');
    expect(remaining).toBe(0);
    expect(unsendable).toBe(0);
  });

  it('scopes to failed rows when retrying, and to both for "all"', async () => {
    const failedWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        failedWrites,
      ),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(failedWrites.statusFilter).toEqual(['failed']);

    const allWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        allWrites,
      ),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(allWrites.statusFilter).toEqual(['pending', 'failed']);
  });

  it.each(['pending', 'failed', 'all'] as const)(
    'never picks a recipient of unknown delivery or opted out (%s)',
    async (scope) => {
      const { plan } = await planBroadcastResume(
        planDb({
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567'),
            {
              ...recipient('r2', '+15559876543'),
              error_message: UNKNOWN_DELIVERY_ERROR,
            },
            {
              ...recipient('r3', '+15550000003'),
              error_message: OPTED_OUT_ERROR,
            },
          ],
        }),
        'acct-1',
        'bc-1',
        scope,
      );

      expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['r1']);
    },
  );

  it('stamps an unconfirmed send as unknown delivery and keeps it charged', async () => {
    const writes: PlanWrites = {};
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const db = Object.assign(planDb({ broadcast: { status: 'active' } }, writes), { rpc });
    sendTemplate.mockReset().mockImplementation(async (args) => {
      args.onRequest();
      throw new MetaUnknownDeliveryError('reset');
    });

    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-1',
        accountId: 'acct-1',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: 'pn-1',
        accessToken: 'token',
        templateRow: null,
        // A trunk zero, so there is another variant it could have tried.
        planned: [{ recipientRowId: 'r1', contactId: 'c1', phone: '4915112345678', params: [] }],
        rejected: 0,
        quotaPeriod: '2027-01-01',
      },
      async () => true,
    );

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(writes.recipientUpdate).toEqual({
      status: 'failed',
      error_message: UNKNOWN_DELIVERY_ERROR,
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('treats a missing or malformed params column as no params', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: [
          // Rows created before migration 038 carry NULL.
          recipient('r1', '+15551234567', null),
          recipient('r2', '+15559876543', 'not-an-array'),
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned.map((p) => p.params)).toEqual([[], []]);
  });

  it('fails unsendable rows up front so they stop blocking the status', async () => {
    const writes: PlanWrites = {};
    const { plan, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567'),
            recipient('r2', null),
            recipient('r3', 'nonsense'),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    // Left 'pending', these would keep the broadcast in 'sending'
    // forever — the exact symptom being fixed.
    expect(unsendable).toBe(2);
    expect(writes.failedIds).toEqual(['r2', 'r3']);
    expect(writes.failedUpdate?.status).toBe('failed');
    expect(plan.planned).toHaveLength(1);
  });

  it('caps one pass and reports the leftover', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 25 }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    // Surfaced to the caller rather than silently dropped.
    expect(remaining).toBe(25);
  });

  it('counts the backlog the 1000-row page did not load', async () => {
    const firstPage = Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: firstPage,
        recipientCount: 2812,
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(remaining).toBe(2812 - RESUME_MAX_PER_REQUEST);
  });

  it('reads past a first page filled with unsendable rows', async () => {
    const writes: PlanWrites = {};
    const rows = [
      ...Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
        recipient(`bad${i}`, null),
      ),
      recipient('ok1', '+15551234567'),
      recipient('ok2', '+15559876543'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['ok1', 'ok2']);
    expect(remaining).toBe(0);
    expect(unsendable).toBe(RESUME_MAX_PER_REQUEST);
    expect(writes.ranges).toEqual([
      [0, RESUME_MAX_PER_REQUEST - 1],
      [RESUME_MAX_PER_REQUEST, 2 * RESUME_MAX_PER_REQUEST - 1],
    ]);
  });

  it('fills the cap from later pages and counts what it left unread', async () => {
    const rows = [
      ...Array.from({ length: 600 }, (_, i) => recipient(`bad${i}`, null)),
      ...Array.from({ length: RESUME_MAX_PER_REQUEST + 400 }, (_, i) =>
        recipient(`ok${i}`, '+1555000' + String(i).padStart(4, '0')),
      ),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(plan.planned[0].recipientRowId).toBe('ok0');
    expect(unsendable).toBe(600);
    expect(remaining).toBe(400);
  });

  it('returns an empty plan with the remainder when the scan budget runs out', async () => {
    const scanLimit = RESUME_MAX_SCAN_PAGES * RESUME_MAX_PER_REQUEST;
    const rows = [
      ...Array.from({ length: scanLimit }, (_, i) => recipient(`bad${i}`, null)),
      recipient('ok', '+15551234567'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(plan.planned).toEqual([]);
    expect(unsendable).toBe(scanLimit);
    expect(remaining).toBe(1);
  });

  it('refuses when every outstanding row is unsendable', async () => {
    const writes: PlanWrites = {};
    await expect(
      planBroadcastResume(
        planDb(
          {
            broadcast: BROADCAST,
            config: CONFIG,
            recipients: [recipient('bad1', null), recipient('bad2', 'nonsense')],
          },
          writes,
        ),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
    expect(writes.failedIds).toEqual(['bad1', 'bad2']);
  });

  it('stamps many unsendable rows in URL-sized batches', async () => {
    const writes: PlanWrites = {};
    const rows = [
      recipient('ok', '+15551234567'),
      ...Array.from({ length: 250 }, (_, i) => recipient(`bad${i}`, null)),
    ];
    const { unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(unsendable).toBe(250);
    const batches = (writes.failedIdBatches ?? []) as string[][];
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toHaveLength(250);
  });

  it('404s a broadcast that is not on this account', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: null }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses when there is nothing outstanding', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: BROADCAST, config: CONFIG, recipients: [] }),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('resolves the template row for header + button components', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: { ...BROADCAST, template_language: 'en_US' },
        config: CONFIG,
        recipients: [recipient('r1', '+15551234567')],
        templates: [
          {
            id: 'tpl-1',
            user_id: 'u-1',
            name: 'order_update',
            // Synced from Meta as bare 'en' — the resolver bridges it.
            language: 'en',
            body_text: 'Your order {{1}} ships on {{2}}',
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.templateRow?.language).toBe('en');
  });
});
