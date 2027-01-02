import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// A resume sends the header media the campaign was started with. Nothing
// between the plan and Meta is stubbed, so the ownership check is the real one.

import { __resetSignedMediaCache } from '@/lib/storage/media-access';
import { deliverBroadcast } from './broadcast-core';
import { planBroadcastResume, RESUME_SCOPES } from './broadcast-resume';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const media = (account: string) =>
  `/api/media/chat-media/account-${account}/1-offer.jpg`;

const h = vi.hoisted(() => ({
  signed: [] as string[],
  sent: [] as { template: { components?: unknown[] } }[],
}));

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/supabase/admin', async () => ({
  supabaseAdmin: (await import('@/lib/flows/admin-client')).supabaseAdmin,
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: async () => ({ data: { result: 'ok' }, error: null }),
    from: () => {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        single: async () => ({
          data: { phone_number_id: 'pn-1', access_token: 'tok' },
          error: null,
        }),
      };
      return b;
    },
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: async (path: string) => {
          h.signed.push(`${bucket}/${path}`);
          return { data: { signedUrl: `https://signed.test/${path}` }, error: null };
        },
      }),
    },
  }),
}));

const TEMPLATE = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'offer',
  category: 'Marketing',
  language: 'en_US',
  header_type: 'image',
  header_media_url: 'https://cdn.example.com/stored.jpg',
  body_text: 'Hello',
  created_at: '2026-01-01T00:00:00Z',
};

const updates: Record<string, unknown>[] = [];

function db(headerMediaUrl: string | null): SupabaseClient {
  const broadcast: Record<string, unknown> = {
    id: 'bc-1',
    template_name: 'offer',
    template_language: 'en_US',
    header_media_url: headerMediaUrl,
  };
  return {
    from(table: string) {
      let columns: string[] = [];
      const b: Record<string, unknown> = {
        select: (list: string) => {
          columns = list.split(',').map((c) => c.trim());
          return b;
        },
        eq: () => b,
        in: () => b,
        order: () => b,
        or: () => b,
        range: () => b,
        update: (row: Record<string, unknown>) => (updates.push(row), b),
        // Only the columns asked for come back.
        maybeSingle: async () => ({
          data:
            table === 'broadcasts'
              ? Object.fromEntries(columns.map((c) => [c, broadcast[c]]))
              : { status: 'active' },
          error: null,
        }),
        then: (resolve: (r: unknown) => unknown) => {
          if (table === 'broadcast_recipients') {
            return resolve({
              data: [
                { id: 'r1', template_params: [], contact: { phone: '+15551234567' } },
              ],
              count: 1,
              error: null,
            });
          }
          return resolve({
            data: table === 'message_templates' ? [TEMPLATE] : [],
            error: null,
          });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

async function resume(headerMediaUrl: string | null, scope = RESUME_SCOPES[0]) {
  const client = db(headerMediaUrl);
  const { plan } = await planBroadcastResume(client, ACCOUNT, 'bc-1', scope);
  await deliverBroadcast(client, plan, async () => true);
}

const sentImages = () => JSON.stringify(h.sent.map((s) => s.template.components));

beforeEach(() => {
  h.signed = [];
  h.sent = [];
  updates.length = 0;
  __resetSignedMediaCache();
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    h.sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resuming a broadcast with header media', () => {
  it.each(RESUME_SCOPES)('sends the saved URL (scope %s)', async (scope) => {
    await resume('https://cdn.example.com/chosen.jpg', scope);

    expect(h.sent).toHaveLength(1);
    expect(sentImages()).toContain('https://cdn.example.com/chosen.jpg');
    expect(sentImages()).not.toContain('stored.jpg');
  });

  it("signs the account's own saved file", async () => {
    await resume(media(ACCOUNT));

    expect(h.signed).toEqual([`chat-media/account-${ACCOUNT}/1-offer.jpg`]);
    expect(sentImages()).toContain('https://signed.test/');
  });

  it("falls back to the template's media when none was saved", async () => {
    await resume(null);

    expect(sentImages()).toContain('https://cdn.example.com/stored.jpg');
  });

  it("refuses another account's file and sends nothing", async () => {
    await resume(media(OTHER));

    expect(h.signed).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(updates).toContainEqual(
      expect.objectContaining({ status: 'failed' }),
    );
  });
});
