import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';

// A db that explodes if touched — these tests cover the param
// validation that MUST short-circuit before any query runs.
function noDb(): SupabaseClient {
  return {
    from() {
      throw new Error('db should not be queried for invalid params');
    },
  } as unknown as SupabaseClient;
}

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation(noDb(), 'acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation(noDb(), 'acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1', source: 'inbox' as const };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', source: 'inbox', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1',
      source: 'inbox', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    // Missing payload entirely.
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    // Too many buttons.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    // Over-long button title.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio (audio carries none) — so it reaches the DB', async () => {
    // Audio is exempt from the caption cap, so validation passes and we
    // proceed to the conversation lookup — proven by the stub throwing.
    const spy = vi.fn(() => {
      throw new Error('reached DB');
    });
    const db = { from: spy } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(spy).toHaveBeenCalledWith('conversations');
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('meta_error', 'boom', 502);
    expect(e.code).toBe('meta_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });
});

// ============================================================
// Full send path — what actually lands in `messages`.
// ============================================================

const sendTemplateMessage = vi.fn(async () => ({ messageId: 'wamid.1' }));

// Stub only the senders — the module also exports INTERACTIVE_LIMITS,
// which `interactive.ts` needs for the payload validation covered above.
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: (...args: unknown[]) =>
    (sendTemplateMessage as unknown as (...a: unknown[]) => unknown)(...args),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

/** What `authorize_send` answers; the gate itself is real. */
const gate = vi.hoisted(() => ({ rpc: vi.fn() }));
const permit = (result: string, status = 'active', period: string | null = null) =>
  gate.rpc.mockImplementation(async (name: string) =>
    name === 'authorize_send'
      ? { data: { result, status, period }, error: null }
      : { data: null, error: null }
  );
const authorisations = () =>
  gate.rpc.mock.calls.filter(([name]) => name === 'authorize_send');
const releases = () =>
  gate.rpc.mock.calls.filter(([name]) => name === 'release_quota');

beforeEach(() => {
  gate.rpc.mockReset();
  permit('ok');
});

vi.mock('@/lib/account-state/limits', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPlanLimit: vi.fn(async () => ({
    code: 'plan_limit_broadcast_recipients',
    limit: 100,
    used: 100,
  })),
}));

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    rpc: gate.rpc,
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.update = () => b;
      b.single = async () =>
        table === 'whatsapp_config'
          ? {
              data: { id: 'cfg-1', phone_number_id: 'pn-1', waba_id: 'waba-1', access_token: 'token' },
              error: null,
            }
          : { data: null, error: null };
      b.maybeSingle = async () => ({ data: null, error: null });
      b.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
      return b;
    },
  }),
}));

const applyPendingMessageStatuses = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses,
}));

interface CapturedWrites {
  message?: Record<string, unknown>;
  conversation?: Record<string, unknown>;
}

/**
 * Supabase fake covering the tables the send path touches. Each table
 * gets a builder that is both chainable and awaitable, so the same
 * object serves `.single()` lookups and the bare `select().eq().eq()`
 * the template resolver uses.
 */
/** Set to make saving the sent message fail. */
let messageSaveError: string | null = null;

function sendPathDb(
  templateRows: unknown[],
  captured: CapturedWrites,
  contact: Record<string, unknown> = { id: 'ct-1', phone: '+15551234567' }
): SupabaseClient {
  const conversation = {
    id: 'cv-1',
    contact,
  };
  const config = {
    id: 'cfg-1',
    phone_number_id: 'pn-1',
    waba_id: 'waba-1',
    access_token: 'token',
  };

  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'conversations') captured.conversation = row;
          return builder;
        },
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => {
          if (table === 'conversations') {
            return { data: conversation, error: null };
          }
          if (table === 'whatsapp_config') return { data: config, error: null };
          if (table === 'messages') {
            if (messageSaveError) {
              return { data: null, error: { message: messageSaveError } };
            }
            return { data: { id: 'msg-1' }, error: null };
          }
          return { data: null, error: null };
        },
        // Bare-await result — only message_templates is read this way.
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? templateRows : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  waba_id: 'waba-1',
  language: 'en',
  meta_template_id: 'meta-1',
  body_text: 'Your order {{1}} ships on {{2}}',
  created_at: '2026-01-01T00:00:00Z',
};

describe('sendMessageToConversation — template persistence', () => {
  it('stores the substituted body when the caller sends no text', async () => {
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
      source: 'inbox',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    expect(result.whatsappMessageId).toBe('wamid.1');
    // Was NULL before the fix — the Inbox rendered an empty bubble.
    expect(captured.message?.content_text).toBe(
      'Your order A123 ships on Friday'
    );
    expect(captured.message?.template_name).toBe('order_update');
    // …and the conversation-list preview reads the body, not '[template]'.
    expect(captured.conversation?.last_message_text).toBe(
      'Your order A123 ships on Friday'
    );
  });

  it('records which teammate sent the message', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['A1', 'Friday'] },
      senderId: 'user-42',
    });
    expect(captured.message?.sender_id).toBe('user-42');
  });

  it('leaves sender_id empty when no teammate is known', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['A1', 'Friday'] },
    });
    expect(captured.message?.sender_id).toBeNull();
  });

  it('reads body values out of the structured params shape too', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['B456', 'Monday'] },
    });
    expect(captured.message?.content_text).toBe(
      'Your order B456 ships on Monday'
    );
  });

  it("does not override the composer's pre-rendered text", async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      contentText: 'rendered by the composer',
    });
    expect(captured.message?.content_text).toBe('rendered by the composer');
  });

  it("sends the local row's language when the caller names none", async () => {
    sendTemplateMessage.mockClear();
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    // Previously pinned to 'en_US', which matched no row and made Meta
    // reject the send as a missing translation.
    expect(
      (sendTemplateMessage.mock.calls[0] as unknown as [{ language: string }])[0]
        .language
    ).toBe('en');
  });

  it('leaves content_text null when the account has no local template row', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'never_synced',
      templateParams: ['A123'],
    });
    // Nothing to render from — the bubble falls back to the template
    // name rather than inventing a body.
    expect(captured.message?.content_text).toBeNull();
    expect(captured.conversation?.last_message_text).toBe('[template]');
  });

  it('stores the header image so the Inbox can render it', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb(
        [
          {
            ...TEMPLATE_ROW,
            header_type: 'image',
            header_media_url: 'https://cdn.example.com/banner.png',
          },
        ],
        captured
      ),
      'acct-1',
      {
        conversationId: 'cv-1',
      source: 'inbox',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );
    expect(captured.message?.media_url).toBe(
      'https://cdn.example.com/banner.png'
    );
  });

  it('stores no media for a template without a media header', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      mediaUrl: 'https://cdn.example.com/ignored.png',
    });
    expect(captured.message?.media_url).toBeNull();
  });
});

// ============================================================
// Business-scoped user IDs
//
// Meta withholds the phone number for a customer who has adopted a
// WhatsApp username, so their contact row carries only `wa_user_id`.
// The send path used to reject those outright with "Contact phone
// number not found" — the business could receive their messages but
// never answer them.
// ============================================================

const BSUID = 'US.13491208655302741918';

describe('sendMessageToConversation — BSUID recipients', () => {
  it('sends to the BSUID when the contact has no phone number', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, { id: 'ct-1', phone: '', wa_user_id: BSUID }),
      'acct-1',
      { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('still prefers the phone number when the contact has both', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '+15551234567',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
    );

    // Only the phone path supports the trunk-prefix variant retry, so
    // it wins whenever we have a usable number.
    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567' })
    );
  });

  it('falls back to the BSUID when the stored phone is unusable', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: 'not-a-number',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('400s when the contact has neither a usable phone nor a BSUID', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '' }),
        'acct-1',
        { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });

  it('ignores a wa_user_id that is not BSUID-shaped', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, {
          id: 'ct-1',
          phone: '',
          wa_user_id: 'garbage',
        }),
        'acct-1',
        { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });
});

describe('sendMessageToConversation — statuses that beat the insert', () => {
  it('applies any status Meta delivered before the row existed', async () => {
    applyPendingMessageStatuses.mockClear();

    await sendMessageToConversation(
      sendPathDb([], {}, { id: 'ct-1', phone: '+15551234567' }),
      'acct-1',
      { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
    );

    expect(applyPendingMessageStatuses).toHaveBeenCalledTimes(1);
    expect(applyPendingMessageStatuses).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'wamid.text'
    );
  });
});

describe('sendMessageToConversation — reply target outside the conversation', () => {
  it('answers not found, and sends nothing', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await expect(
      sendMessageToConversation(sendPathDb([], {}), 'acct-1', {
        conversationId: 'cv-1',
      source: 'inbox',
        messageType: 'text',
        contentText: 'hi',
        replyToMessageId: 'a-message-of-another-conversation',
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(vi.mocked(sendTextMessage)).not.toHaveBeenCalled();
  });
});

describe('sendMessageToConversation — the sent message cannot be saved', () => {
  it('says so without the database error', async () => {
    messageSaveError = 'relation secret_table does not exist';

    const error = await sendMessageToConversation(sendPathDb([], {}), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'text',
      contentText: 'hi',
    }).catch((err: Error) => err);
    messageSaveError = null;

    expect((error as Error).message).toContain('failed to save');
    expect((error as Error).message).not.toContain('secret_table');
  });
});

describe('sendMessageToConversation — what a failure may say', () => {
  const send = () =>
    sendMessageToConversation(sendPathDb([], {}), 'acct-1', {
      conversationId: 'cv-1',
      source: 'inbox',
      messageType: 'text',
      contentText: 'hi',
    }).catch((err: Error) => err);

  it('keeps an error that quotes the token out of the answer and the log', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockRejectedValueOnce(
      new TypeError('"Bearer FAKE-TOKEN" is an invalid header value.')
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = await send();

    const logged = log.mock.calls.flat().join(' ');
    log.mockRestore();
    expect((error as Error).message).toContain('Meta API error');
    expect((error as Error).message).not.toContain('FAKE-TOKEN');
    expect(logged).not.toContain('FAKE-TOKEN');
  });

  it("passes Meta's own message on", async () => {
    const { sendTextMessage, MetaApiError } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockRejectedValueOnce(
      new MetaApiError('Template is paused', { httpStatus: 400 })
    );

    expect(((await send()) as Error).message).toContain('Template is paused');
  });

  it('tells the user a send that timed out may have been delivered', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    const { MetaTimeoutError } = await import('@/lib/errors');
    vi.mocked(sendTextMessage).mockRejectedValueOnce(new MetaTimeoutError('slow'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = (await send()) as Error & { code: string; status: number };

    log.mockRestore();
    expect(error.code).toBe('meta_timeout');
    expect(error.status).toBe(504);
    expect(error.message).toContain('may have been delivered');
  });

  it('says the same of a send whose answer was lost', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    const { MetaUnknownDeliveryError } = await import('@/lib/errors');
    vi.mocked(sendTextMessage).mockRejectedValueOnce(new MetaUnknownDeliveryError('reset'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = (await send()) as Error & { code: string };

    log.mockRestore();
    expect(error.code).toBe('meta_timeout');
    expect(error.message).toContain('may have been delivered');
  });

  it('logs only the code of a failed save', async () => {
    messageSaveError = 'Failing row contains (hello, secret customer text)';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await send();

    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    messageSaveError = null;
    expect(logged).not.toContain('secret customer text');
  });
});

describe('sendMessageToConversation — phone numbers in the log', () => {
  it('names the contact, not the number, when it corrects one', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockReset();
    vi.mocked(sendTextMessage)
      .mockRejectedValueOnce(
        new MetaApiError('(#131030) Recipient phone number not in allowed list', {
          httpStatus: 400,
        })
      )
      .mockResolvedValue({ messageId: 'wamid.text' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await sendMessageToConversation(
      sendPathDb([], {}, { id: 'ct-1', phone: '+4915112345678' }),
      'acct-1',
      { conversationId: 'cv-1',
      source: 'inbox', messageType: 'text', contentText: 'hi' }
    );

    const logged = [...warn.mock.calls, ...log.mock.calls].flat().join(' ');
    warn.mockRestore();
    log.mockRestore();
    expect(logged).toContain('ct-1');
    expect(logged).not.toMatch(/15112345678/);
  });
});

// ============================================================
// The send gate (decision 0007): one permit per message, before Meta.
// ============================================================

describe('sendMessageToConversation — the send gate', () => {
  const text = (source: 'inbox' | 'api' = 'inbox') => ({
    conversationId: 'cv-1',
    source,
    messageType: 'text',
    contentText: 'hi',
  });
  const template = (source: 'inbox' | 'api' = 'api') => ({
    conversationId: 'cv-1',
    source,
    messageType: 'template',
    templateName: 'order_update',
    templateParams: ['A123', 'Friday'],
  });
  const marketingRow = { ...TEMPLATE_ROW, category: 'Marketing' };

  const meta = async () => {
    const api = await import('@/lib/whatsapp/meta-api');
    vi.mocked(api.sendTextMessage)
      .mockReset()
      .mockResolvedValue({ messageId: 'wamid.text' });
    sendTemplateMessage.mockReset().mockResolvedValue({ messageId: 'wamid.1' });
    return api;
  };

  const refused = (rows: unknown[], params: SendMessageParams) =>
    sendMessageToConversation(sendPathDb(rows, {}), 'acct-1', params).then(
      () => {
        throw new Error('did not throw');
      },
      (err: unknown) => err as SendMessageError
    );

  it('refuses a suspended account with 403 and does not call Meta', async () => {
    const { sendTextMessage } = await meta();
    permit('account_not_writable', 'suspended');

    const error = await refused([], text());

    expect(error).toBeInstanceOf(SendMessageError);
    expect(error).toMatchObject({ status: 403, code: 'account_suspended' });
    expect(error.message).not.toContain('Meta');
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('answers 409 for a template to an opted-out contact via the API', async () => {
    await meta();
    permit('contact_opted_out');

    const error = await refused([TEMPLATE_ROW], template('api'));

    expect(error).toBeInstanceOf(SendMessageError);
    expect(error).toMatchObject({ status: 409, code: 'contact_opted_out' });
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(authorisations()[0][1]).toMatchObject({
      p_kind: 'template',
      p_source: 'api',
    });
  });

  it('asks for free text from the inbox as a session send, which the gate lets through to an opted-out contact', async () => {
    const { sendTextMessage } = await meta();

    await sendMessageToConversation(sendPathDb([], {}), 'acct-1', text('inbox'));

    expect(authorisations()).toEqual([
      [
        'authorize_send',
        {
          p_account_id: 'acct-1',
          p_contact_id: 'ct-1',
          p_phone: '15551234567',
          p_kind: 'session',
          p_category: null,
          p_source: 'inbox',
          p_prepaid: false,
        },
      ],
    ]);
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('gives the gate the WhatsApp user id of a contact without a phone', async () => {
    await meta();

    await sendMessageToConversation(
      sendPathDb([], {}, { id: 'ct-1', phone: '', wa_user_id: BSUID }),
      'acct-1',
      text()
    );

    expect(authorisations()[0][1]).toMatchObject({ p_phone: BSUID });
  });

  it('refuses a Marketing template over quota with 402 and does not call Meta', async () => {
    await meta();
    permit('plan_limit_broadcast_recipients');

    const error = await refused([marketingRow], template());

    expect(error).toMatchObject({
      status: 402,
      code: 'plan_limit_broadcast_recipients',
    });
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(authorisations()[0][1]).toMatchObject({ p_category: 'Marketing' });
  });

  it.each([
    ['inbox', 'en_GB', TEMPLATE_ROW, 'Marketing'],
    ['api', 'en_GB', TEMPLATE_ROW, 'Marketing'],
    ['api', 'en_GB', { ...TEMPLATE_ROW, language: 'en_US' }, 'Marketing'],
    ['api', 'en', TEMPLATE_ROW, 'Utility'],
    ['api', 'en', { ...TEMPLATE_ROW, meta_template_id: null }, 'Marketing'],
  ] as const)(
    'from %s, sending %s authorises the row %o as %s',
    async (source, templateLanguage, templateRow, category) => {
      await meta();

      await sendMessageToConversation(sendPathDb([templateRow], {}), 'acct-1', {
        ...template(source),
        templateLanguage,
      });

      expect(authorisations()[0][1]).toMatchObject({ p_category: category });
      expect(sendTemplateMessage).toHaveBeenCalledWith(
        expect.objectContaining({ language: templateLanguage })
      );
    }
  );

  it.each([
    ['the row category', [TEMPLATE_ROW], 'Utility'],
    ['Marketing for a row without one', [{ ...TEMPLATE_ROW, category: null }], 'Marketing'],
    ['nothing when there is no row', [], null],
  ])('authorises a template with %s', async (_name, rows, category) => {
    await meta();

    await sendMessageToConversation(sendPathDb(rows, {}), 'acct-1', template());

    expect(authorisations()[0][1]).toMatchObject({ p_category: category });
  });

  it('authorises once when the first phone variant is rejected', async () => {
    const { sendTextMessage, MetaApiError } = await meta();
    vi.mocked(sendTextMessage).mockRejectedValueOnce(
      new MetaApiError('(#131030) Recipient phone number not in allowed list', {
        httpStatus: 400,
      })
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await sendMessageToConversation(sendPathDb([], {}), 'acct-1', text());

    warn.mockRestore();
    log.mockRestore();
    expect(sendTextMessage).toHaveBeenCalledTimes(2);
    expect(authorisations()).toHaveLength(1);
  });

  it('keeps the unit of a template Meta rejected after the request', async () => {
    const { MetaApiError } = await meta();
    permit('ok', 'active', '2027-01-01');
    sendTemplateMessage.mockImplementation((async (args: { onRequest: () => void }) => {
      args.onRequest();
      throw new MetaApiError('Template is paused', { httpStatus: 400 });
    }) as never);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = await refused([marketingRow], template());

    log.mockRestore();
    expect(error).toMatchObject({ status: 502, code: 'meta_error' });
    expect(error.message).toContain('Template is paused');
    expect(releases()).toHaveLength(0);
  });

  it('does not report a gate that cannot answer as a Meta error', async () => {
    const { sendTextMessage } = await meta();
    gate.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });

    const error = await refused([], text());

    expect(error).not.toBeInstanceOf(SendMessageError);
    expect(error.message).not.toContain('Meta');
    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});
