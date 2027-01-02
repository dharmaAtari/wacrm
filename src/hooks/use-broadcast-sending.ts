'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  BATCH_SEND_ATTEMPTS,
  batchRetryDelayMs,
  UNKNOWN_DELIVERY_ERROR,
} from '@/lib/broadcast-retry';
import {
  fetchTaggedContactIds,
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience';
import {
  broadcastQuotaMessage,
  planLimitCode,
  planLimitMessage,
} from '@/lib/account-state/limit-messages';
import {
  contactLimitMessage,
  fetchAccountUsage,
  remainingBroadcastQuota,
} from '@/lib/account-state/usage';
import {
  STATE_MESSAGE_KEYS,
  writeRefusalCode,
} from '@/lib/account-state/status';
import { fetchAccountState } from '@/lib/account-state/view';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { contactVariableValue } from '@/lib/broadcast-variables';
import {
  acquireWizardDeliveryLease,
  renewWizardDeliveryLease,
  type DeliveryLeaseResult,
} from '@/lib/whatsapp/broadcast-delivery-lease';
import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query';
import { BroadcastRecipient, Contact, MessageTemplate } from '@/types';
import { getT } from '@/lib/i18n/translate';

export type {
  AudienceConfig,
  CustomFieldFilter,
  CustomFieldOperator,
} from '@/lib/broadcast-audience';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
}

export type BroadcastSendInterruption = 'lease_lost' | 'lease_error';

export interface BroadcastSendOutcome {
  broadcastId: string;
  interruption: BroadcastSendInterruption | null;
  /**
   * Why the send stopped part way (the plan's or the account's refusal, or a
   * batch with an unknown result); the rest stay pending.
   */
  refusalMessage: string | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<BroadcastSendOutcome>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 10 per batch + 1 s pause matches the spec
 * and keeps us comfortably under Meta's per-phone-number messaging
 * rate so a large broadcast never trips the upstream limiter.
 *
 * Note this shape when touching `RATE_LIMITS.broadcast`: a campaign is
 * many calls to `/api/whatsapp/broadcast`, not one. A 1 000-recipient
 * send is ~100 calls over several minutes, and a bucket sized for
 * "one call per campaign" throttles most of it away.
 */
const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class DeliveryLeaseInterrupted extends Error {
  constructor(readonly interruption: BroadcastSendInterruption) {
    super(interruption);
  }
}

function heldLeaseOrThrow(result: DeliveryLeaseResult): string {
  if (result.status === 'held') return result.lease;
  if (result.status === 'error') {
    // The message is raw database text: it stays out of the console.
    console.error('[broadcast] delivery lease renewal failed');
  }
  throw new DeliveryLeaseInterrupted(
    result.status === 'lost' ? 'lease_lost' : 'lease_error',
  );
}

/**
 * Refuses, before anything is written, an audience that does not fit in what
 * is left of the quota. When usage cannot be read the send goes on: the
 * server refuses on its own.
 */
function quotaCheck() {
  const usage = fetchAccountUsage();
  return async (recipients: number) => {
    const current = await usage;
    if (!current) return;
    const remaining = remainingBroadcastQuota(current);
    if (remaining === null || recipients <= remaining) return;
    throw new Error(
      broadcastQuotaMessage(current.broadcast_recipients.limit, remaining),
    );
  };
}

/**
 * Why the account may not send, or null when it may or that cannot be read.
 * A stopped account loses its delivery lease too.
 */
async function accountStopReason(): Promise<string | null> {
  const load = await fetchAccountState();
  if (load.kind !== 'ok') return null;
  const code = writeRefusalCode(load.state.status);
  return code && getT('LibErrors.auth')(STATE_MESSAGE_KEYS[code]);
}

/** The send route refused a batch; the message is its answer to the user. */
class BatchRefused extends Error {}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed' | 'not_sent';
  whatsapp_message_id?: string;
  error?: string;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') return contactVariableValue(contact, v.value) ?? '';

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  const rows = await fetchAllInChunks<
    { contact_id: string; custom_field_id: string; value: string | null },
    string
  >(contactIds, (slice, from, to) =>
    supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice)
      .order('id')
      .range(from, to),
  );

  for (const row of rows) {
    const bucket = index.get(row.contact_id) ?? new Map<string, string>();
    bucket.set(row.custom_field_id, row.value ?? '');
    index.set(row.contact_id, bucket);
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const t = getT('Broadcasts.sending');
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function resolveAudience(
    audience: AudienceConfig,
    checkQuota: (recipients: number) => Promise<void>,
  ): Promise<Contact[]> {
    const supabase = createClient();
    return resolveAudienceContacts(supabase, audience, (rows) =>
      upsertCsvContacts(supabase, rows, audience.excludeTagIds, checkQuota),
    );
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   *
   * Matching is on the normalized number throughout, so it agrees with
   * the account-wide unique index rather than colliding with it.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
    excludeTagIds: string[] | undefined,
    checkQuota: (recipients: number) => Promise<void>,
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error(t('notSignedIn'));
    }
    if (!accountId) {
      throw new Error(t('notLinkedToAccount'));
    }

    // De-duplicate within the CSV on the NORMALIZED number — the same
    // key the DB's UNIQUE (account_id, phone_normalized) index uses
    // (migration 022). Keyed on the raw string instead, "+1 555-0100"
    // and "15550100" survived as two rows and the insert below died on
    // a 23505, failing the whole broadcast.
    const uniqueByKey = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      const key = normalizeKey(row.phone);
      if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row);
    }
    const keys = [...uniqueByKey.keys()];

    // Single round-trip lookup of the contacts already in this ACCOUNT.
    // Scoping to `user_id` missed rows a teammate created on a shared
    // account, so those numbers looked new and their inserts collided
    // with the account-wide unique index.
    let existing: Contact[];
    try {
      existing = await fetchAllInChunks<Contact, string>(
        keys,
        (slice, from, to) =>
          supabase
            .from('contacts')
            .select('*')
            .eq('account_id', accountId)
            .in('phone_normalized', slice)
            .order('id')
            .range(from, to),
      );
    } catch {
      throw new Error(t('lookupCsvContactsFailed'));
    }

    const byKey = new Map<string, Contact>();
    for (const c of existing) {
      const key = normalizeKey(c.phone ?? '');
      if (key) byKey.set(key, c);
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = keys
      .filter((k) => !byKey.has(k))
      .map((k) => uniqueByKey.get(k)!)
      .map((row) => ({
        user_id: user.id,
        account_id: accountId,
        phone: row.phone,
        name: row.name ?? null,
      }));

    // Checked here too, so that a refused campaign leaves no new contacts.
    // A new contact has no tags, so only a known one can be excluded.
    const excluded = excludeTagIds?.length
      ? await fetchTaggedContactIds(supabase, excludeTagIds)
      : new Set<string>();
    // Opted-out contacts are left out of the send too.
    const known = [...byKey.values()].filter(
      (c) => !excluded.has(c.id) && !c.opted_out_at,
    );
    await checkQuota(known.length + missing.length);

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        const limitMessage = await contactLimitMessage(insertErr);
        if (limitMessage) throw new Error(limitMessage);
        throw new Error(t('createCsvContactsFailed'));
      }
      for (const c of (inserted ?? []) as Contact[]) {
        const key = normalizeKey(c.phone ?? '');
        if (key) byKey.set(key, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return keys
      .map((k) => byKey.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<BroadcastSendOutcome> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error(t('notSignedIn'));
      }
      if (!accountId) {
        throw new Error(t('notLinkedToAccount'));
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const checkQuota = quotaCheck();
      const contacts = await resolveAudience(payload.audience, checkQuota);

      if (contacts.length === 0) {
        throw new Error(t('noContactsForAudience'));
      }

      await checkQuota(contacts.length);

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted. Saved on the broadcast so that a resume or
      // retry sends the same file.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          ...(messageParams
            ? { header_media_url: messageParams.headerMediaUrl }
            : {}),
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
            countryCode: payload.audience.countryCode,
          },
          status: 'sending',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(t('createBroadcastFailed'));
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values are fetched BEFORE the insert so each row can
      // carry its resolved template params. Those params are what makes
      // the campaign resumable server-side: the send loop
      // below runs in this browser tab, and if the tab goes away the
      // only record of what {{1}} should be for each contact is this
      // column. Resolving once here also means the resume sends exactly
      // what this pass would have.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          ),
        ]),
      );
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        template_params: paramsByContact.get(contact.id) ?? [],
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          // Previous impl logged and marched on — the broadcast then ran
          // with an incomplete recipient set, so webhook status updates
          // couldn't find some rows and the aggregate counts drifted.
          // Flip the broadcast to failed so the user sees the problem
          // immediately, then throw to abort the send loop.
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
              delivery_lease_until: null,
            })
            .eq('id', broadcast.id);
          throw new Error(
            t('insertRecipientBatchFailed', {
              batch: i / INSERT_BATCH_SIZE + 1,
            }),
          );
        }
      }

      // ── Step 4: Fetch recipients back (joined contact) ────────────
      setProgress(30);
      let recipients: BroadcastRecipient[];
      try {
        recipients = await fetchAllPages<BroadcastRecipient>(
          (from, to) =>
            supabase
              .from('broadcast_recipients')
              .select('*, contact:contacts(*)')
              .eq('broadcast_id', broadcast.id)
              .order('id')
              .range(from, to),
        );
      } catch {
        throw new Error(t('fetchRecipientsFailed'));
      }

      let failedCount = 0;
      const totalRecipients = recipients.length;

      let heldLease: string | null = null;
      const keepDeliveryLease = async () => {
        heldLease = heldLeaseOrThrow(
          heldLease === null
            ? await acquireWizardDeliveryLease(supabase, broadcast.id)
            : await renewWizardDeliveryLease(supabase, broadcast.id, heldLease),
        );
      };
      let interruption: BroadcastSendInterruption | null = null;
      let refusalMessage: string | null = null;
      const leaseEnded = async (ended: BroadcastSendInterruption) => {
        const reason =
          ended === 'lease_lost' ? await accountStopReason() : null;
        if (reason) refusalMessage = reason;
        else interruption = ended;
      };

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);

        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => ({
            phone: r.contact!.phone as string,
            // Read back off the row rather than re-resolved, so this
            // pass and any later resume send identical params.
            params: Array.isArray(r.template_params) ? r.template_params : [],
            ...(messageParams ? { messageParams } : {}),
          }));

        if (apiRecipients.length === 0) continue;

        try {
          await keepDeliveryLease();
        } catch (err) {
          if (!(err instanceof DeliveryLeaseInterrupted)) throw err;
          await leaseEnded(err.interruption);
          break;
        }

        let mayHaveSent = false;
        // The server said what it did with this batch.
        let answered = false;
        // Rows of this batch that already say what happened to them.
        const recorded = new Set<string>();
        try {
          // Send the batch, waiting out a 429 rather than writing the
          // whole batch off as failed. Only 429 is replayed — see
          // batchRetryDelayMs for why nothing else can be.
          let data: {
            error?: string;
            code?: string;
            results?: BroadcastApiResult[];
          } = {};
          for (let attempt = 1; ; attempt++) {
            // Until a refusal is read, the server may have sent.
            mayHaveSent = true;
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                recipients: apiRecipients,
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
              }),
            });

            data = await res.json();
            mayHaveSent = res.ok || res.status >= 500;
            if (res.ok) {
              answered = true;
              break;
            }

            // Over the plan's quota: no later batch will fit either. Nothing
            // of this one reached Meta, so it stays pending for Resume.
            if (res.status === 402) {
              refusalMessage =
                data.error ??
                planLimitMessage({
                  code: planLimitCode({ message: data.code }) ??
                    'plan_limit_broadcast_recipients',
                  limit: null,
                });
              break;
            }

            // The account may not send: the same for every later batch.
            if (res.status === 403 && data.code?.startsWith('account_')) {
              refusalMessage = data.error || t('apiRequestFailed');
              break;
            }

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new BatchRefused(data.error || t('apiRequestFailed'));
            }
            await sleep(retryIn);
            await keepDeliveryLease();
          }

          if (refusalMessage) break;

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            resultsByPhone.set(r.phone, r);
          }

          for (const recipient of batch) {
            const phone = recipient.contact?.phone;
            const result = phone ? resultsByPhone.get(phone) : undefined;

            if (!result) {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  // A number that was sent but not answered for may have
                  // been messaged.
                  error_message: phone
                    ? UNKNOWN_DELIVERY_ERROR
                    : t('noPhoneOnContact'),
                })
                .eq('id', recipient.id);
              recorded.add(recipient.id);
              continue;
            }

            // The server did not try this one: it stays pending, and no
            // further batch is sent.
            if (result.status === 'not_sent') {
              refusalMessage = result.error ?? t('unknownError');
              recorded.add(recipient.id);
              continue;
            }

            if (result.status === 'sent') {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'sent',
                  sent_at: new Date().toISOString(),
                  whatsapp_message_id: result.whatsapp_message_id ?? null,
                  error_message: null,
                })
                .eq('id', recipient.id);
            } else {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: result.error ?? t('unknownError'),
                })
                .eq('id', recipient.id);
            }
            recorded.add(recipient.id);
          }
          if (refusalMessage) break;
        } catch (err) {
          if (err instanceof DeliveryLeaseInterrupted) {
            await leaseEnded(err.interruption);
            break;
          }
          // Only text written for the user is stored: it is shown and
          // exported, and a raw error can quote what it was working on.
          const errorMessage = mayHaveSent
            ? UNKNOWN_DELIVERY_ERROR
            : err instanceof BatchRefused
              ? err.message
              : t('unknownError');
          for (const recipient of batch) {
            if (recorded.has(recipient.id)) continue;
            failedCount++;
            await supabase
              .from('broadcast_recipients')
              .update({
                status: 'failed',
                error_message: errorMessage,
              })
              .eq('id', recipient.id);
          }
          // A lost answer or a server error: later batches could go the same
          // way, and each would be one more that nobody can resend.
          if (
            mayHaveSent &&
            !answered &&
            i + SEND_BATCH_SIZE < recipients.length
          ) {
            refusalMessage = t('sendResultUnknown');
            break;
          }
        }

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      // Aggregate counts are maintained by the DB trigger (migration
      // 003); we only flip the final status here.
      setProgress(95);
      if (!interruption) {
        // A stopped campaign stays 'sending' with pending recipients, which
        // the detail page offers to resume; only the lease is given back.
        const finalStatus = failedCount === totalRecipients ? 'failed' : 'sent';
        const finalize = supabase
          .from('broadcasts')
          .update(
            refusalMessage
              ? { delivery_lease_until: null }
              : { status: finalStatus, delivery_lease_until: null },
          )
          .eq('id', broadcast.id);
        await (heldLease === null
          ? finalize.is('delivery_lease_until', null)
          : finalize.eq('delivery_lease_until', heldLease));
      }

      setProgress(100);
      return { broadcastId: broadcast.id, interruption, refusalMessage };
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
