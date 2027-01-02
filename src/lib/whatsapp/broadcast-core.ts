// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template through the
//                        send gate (phone-variant retry), stamp each
//                        recipient row, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { SendRefusedError, withSendPermit } from '@/lib/sending/gate';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { templateSendCategory } from '@/lib/whatsapp/template-send-category';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import { LEASE_RENEWAL_EVERY } from '@/lib/account-state/load';
import {
  releaseBroadcastQuota,
  reserveBroadcastQuota,
} from '@/lib/whatsapp/broadcast-quota';
import { loadPlanLimit, planLimitMessage } from '@/lib/account-state/limits';
import { MetaUnknownDeliveryError, UserFacingError, errorForLog, publicErrorText } from '@/lib/errors'
import { OPTED_OUT_ERROR, UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'
import { chunk } from '@/lib/supabase/paged-query'
import { getT } from '@/lib/i18n/translate'

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends UserFacingError {
  readonly code: string;
  readonly status: number;
  /** On `nothing_to_resume`: how many were dropped as opted out. */
  optedOut?: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  contactId: string;
  phone: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  accountId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  /** The header media chosen for the campaign; else the template's is used. */
  headerMediaUrl?: string;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
  /**
   * The quota period charged for `planned`. Set by whoever reserved;
   * {@link deliverBroadcast} gives back to it what it never sends.
   */
  quotaPeriod?: string;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
  /** Recipients left out because they have opted out. */
  optedOut: number;
}

export const MAX_RECIPIENTS = 1000;

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / the broadcast quota / a DB failure — nothing is sent in
 * this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage,
    config.waba_id
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell.
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  // Opted-out contacts are dropped before anything is charged. The send
  // gate asks again for each one, which also covers a later opt-out.
  const optedOut = await fetchOptedOut(
    db,
    accountId,
    deduped.map((r) => r.contactId)
  );
  const wanted = deduped.filter((r) => !optedOut.has(r.contactId));
  if (wanted.length === 0) {
    throw new BroadcastError(
      'bad_request',
      getT('LibErrors.send')('allRecipientsOptedOut'),
      400
    );
  }

  // Reserve before anything is stored or sent.
  const quotaPeriod = await reserveBroadcastQuota(db, accountId, wanted.length);
  if (quotaPeriod === null) {
    const refusal = await loadPlanLimit(
      db,
      accountId,
      'plan_limit_broadcast_recipients'
    );
    throw new BroadcastError(refusal.code, planLimitMessage(refusal), 402);
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan. The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const insert = async () => {
    const { data, error } = await db.rpc('create_broadcast_with_recipients', {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: wanted.length,
      p_contact_ids: wanted.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: wanted.map((r) => r.params),
    });
    if (error || !data || data.length === 0) {
      console.error('[broadcast-core] create broadcast error:', error?.code);
      throw new BroadcastError('internal', 'Failed to create broadcast', 500);
    }
    return data;
  };
  const createdRows = await insert().catch(async (err) => {
    await releaseBroadcastQuota(db, accountId, quotaPeriod, wanted.length);
    throw err;
  });

  const broadcastId = createdRows[0].broadcast_id as string;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(wanted.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return {
        recipientRowId: row.recipient_id,
        contactId: row.contact_id,
        phone: r.phone,
        params: r.params,
      };
    }
  );

  return {
    broadcastId,
    accountId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    quotaPeriod,
    duplicates: resolved.length - deduped.length,
    optedOut: optedOut.size,
  };
}

/** Which of these contacts of the account have opted out. */
async function fetchOptedOut(
  db: SupabaseClient,
  accountId: string,
  contactIds: string[]
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const ids of chunk(contactIds)) {
    const { data, error } = await db
      .from('contacts')
      .select('id')
      .eq('account_id', accountId)
      .in('id', ids)
      .not('opted_out_at', 'is', null);
    if (error) {
      console.error('[broadcast-core] opt-out read failed:', error.code);
      throw new BroadcastError('internal', 'Failed to create broadcast', 500);
    }
    for (const row of data ?? []) found.add(row.id);
  }
  return found;
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (one send permit each, with phone-variant retry) and stamp its
 * `broadcast_recipients` row. One recipient's failure never aborts the
 * rest; a refused account, or a gate that cannot answer, stops the pass
 * and leaves the rest pending. Designed to run inside `after()`.
 *
 * `keepLock` renews the caller's delivery lock during the pass; when it
 * answers false the pass stops and leaves the campaign to its new owner.
 *
 * However the pass ends, the quota reserved for recipients it never
 * handed to Meta is given back.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan,
  keepLock: () => Promise<boolean>
): Promise<void> {
  let handed = 0;
  try {
    await sendPlanned(db, plan, keepLock, () => handed++);
  } finally {
    if (plan.quotaPeriod) {
      await releaseBroadcastQuota(
        db,
        plan.accountId,
        plan.quotaPeriod,
        plan.planned.length - handed
      );
    }
  }
}

async function sendPlanned(
  db: SupabaseClient,
  plan: BroadcastPlan,
  keepLock: () => Promise<boolean>,
  onHanded: () => void
): Promise<void> {
  // Mirrors account_transition: unsent recipients stay 'pending', so the
  // campaign can be resumed later.
  const markStopped = async () => {
    await db
      .from('broadcasts')
      .update({ status: 'failed', updated_at: new Date().toISOString() })
      .eq('id', plan.broadcastId)
      .eq('account_id', plan.accountId)
      .eq('status', 'sending');
  };
  const templateCategory = templateSendCategory(
    plan.templateRow,
    plan.templateLanguage
  );

  for (const [index, recipient] of plan.planned.entries()) {
    if (index > 0 && index % LEASE_RENEWAL_EVERY === 0) {
      if (!(await keepLock())) return;
    }

    let sentMessageId: string | null = null;
    let lastError: string | null = null;
    // Counted once, however many variants are tried.
    let requested = false;
    const onRequest = () => {
      if (!requested) onHanded();
      requested = true;
    };
    let permitted = false;
    try {
      await withSendPermit(
        {
          accountId: plan.accountId,
          contactId: recipient.contactId,
          phone: recipient.phone,
          kind: 'template',
          templateCategory,
          source: 'broadcast',
          prepaid: true,
        },
        async (sender) => {
          permitted = true;
          for (const variant of phoneVariants(recipient.phone)) {
            try {
              const result = await sender.template({
                phoneNumberId: plan.phoneNumberId,
                accessToken: plan.accessToken,
                to: variant,
                accountId: plan.accountId,
                templateName: plan.templateRow?.name ?? plan.templateName,
                language: plan.templateLanguage,
                template: plan.templateRow ?? undefined,
                params: recipient.params,
                messageParams: plan.headerMediaUrl
                  ? { headerMediaUrl: plan.headerMediaUrl }
                  : undefined,
                onRequest,
              });
              sentMessageId = result.messageId;
              lastError = null;
              break;
            } catch (error) {
              const message = publicErrorText(
                error,
                getT('LibErrors.send')('requestFailed')
              );
              lastError = message;
              if (error instanceof MetaUnknownDeliveryError) {
                lastError = UNKNOWN_DELIVERY_ERROR;
                break;
              }
              // Only a "recipient not allowed" error is worth another variant.
              if (!isRecipientNotAllowedError(message)) break;
            }
          }
        }
      );
    } catch (error) {
      if (permitted) throw error;
      if (!(error instanceof SendRefusedError)) {
        // The gate could not answer: this one and the rest stay pending.
        console.error('[broadcast-core] send gate failed:', errorForLog(error));
        return;
      }
      if (error.code.startsWith('account_')) {
        await markStopped();
        return;
      }
      lastError =
        error.code === 'contact_opted_out'
          ? OPTED_OUT_ERROR
          : publicErrorText(error, getT('LibErrors.send')('requestFailed'));
    }

    if (sentMessageId) {
      await db
        .from('broadcast_recipients')
        .update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          whatsapp_message_id: sentMessageId,
          error_message: null,
        })
        .eq('id', recipient.recipientRowId);
    } else {
      await db
        .from('broadcast_recipients')
        .update({
          status: 'failed',
          error_message: lastError || 'Unknown error',
        })
        .eq('id', recipient.recipientRowId);
    }
  }

  await finalizeBroadcastStatus(db, plan.accountId, plan.broadcastId);
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  /** 'failed' to settle a stopped campaign that has no one left to send to. */
  from: 'sending' | 'failed' = 'sending'
): Promise<void> {
  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);
  // Nothing to tell a stopped campaign's status from.
  if (from === 'failed' && !total) return;

  await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    // A suspension may have stopped it while this pass was running.
    .eq('status', from);
}
