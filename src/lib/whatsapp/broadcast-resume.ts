// ============================================================
// Broadcast resume / retry.
//
// The dashboard wizard drives its own send loop from the browser tab
// that started the campaign, so closing the tab abandons the campaign
// mid-flight: the remaining recipients stay 'pending' and the
// broadcast sits in 'sending' forever. This module is the recovery —
// and the same machinery answers the reporter's other two asks,
// "reprocess pending" and "reprocess failed".
//
// It deliberately reuses `deliverBroadcast` rather than growing a
// second fan-out loop: same phone-variant retry, same per-recipient
// stamping, same trigger-owned counts.
//
// What it does NOT do is move the *initial* send server-side. The
// wizard still owns that; this makes an abandoned one recoverable.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/flows/admin-client';

import {
  BroadcastError,
  finalizeBroadcastStatus,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import { chunk } from '@/lib/supabase/paged-query';
import { OPTED_OUT_ERROR, UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';

/** Which recipients a resume pass picks up. */
export type ResumeScope = 'pending' | 'failed' | 'all';

export const RESUME_SCOPES: readonly ResumeScope[] = [
  'pending',
  'failed',
  'all',
];

/**
 * Recipients delivered per resume request. One pass runs inside
 * `after()`, so it is bounded by the host's function timeout — the cap
 * keeps a 5 000-recipient backlog from being one un-completable unit
 * of work. Whatever is left stays 'pending' and the caller is told how
 * many, so the UI can offer Resume again. Matches the public API's
 * per-request recipient cap.
 */
export const RESUME_MAX_PER_REQUEST = 1000;

export const RESUME_MAX_SCAN_PAGES = 25;

function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

/** A claimed delivery lock. The stamp says which pass owns it. */
export interface BroadcastDeliveryLock {
  accountId: string;
  broadcastId: string;
  /** The `delivery_locked_at` this pass last wrote. */
  heldAt: string;
}

/**
 * Take the delivery lock for a broadcast.
 *
 * One conditional UPDATE, so the claim is atomic: a concurrent caller's
 * WHERE no longer matches and it gets `null`. Returns null when the
 * broadcast doesn't exist on this account, too — the caller treats both
 * as "not yours to run".
 */
export async function claimBroadcastDelivery(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<BroadcastDeliveryLock | null> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();
  const heldAt = now.toISOString();

  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: heldAt, delivery_lease_until: null })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .or(
      `and(or(delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}),or(delivery_lease_until.is.null,delivery_lease_until.lt.${now.toISOString()}))`
    )
    .select('id');

  if (error) {
    console.error('[broadcast-resume] claim failed:', error.code);
    return null;
  }
  return Array.isArray(data) && data.length > 0
    ? { accountId, broadcastId, heldAt }
    : null;
}

/**
 * Keep the lock for another stretch of a pass. False means it is not
 * ours any more (or that cannot be told), so the pass must stop.
 *
 * Not `renew_broadcast_delivery_lease`: that function asks who is signed
 * in, and a server pass runs with the service role. A lease set by the
 * dashboard wizard also means the broadcast has another owner.
 */
export async function renewBroadcastDelivery(
  db: SupabaseClient,
  lock: BroadcastDeliveryLock,
  now: Date = new Date()
): Promise<boolean> {
  const heldAt = now.toISOString();
  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: heldAt })
    .eq('id', lock.broadcastId)
    .eq('account_id', lock.accountId)
    .eq('delivery_locked_at', lock.heldAt)
    .is('delivery_lease_until', null)
    .select('id');

  if (error) {
    console.error('[broadcast-resume] renew failed:', error.code);
    return false;
  }
  if (!Array.isArray(data) || data.length === 0) return false;
  lock.heldAt = heldAt;
  return true;
}

/**
 * Release the delivery lock, only if this pass still holds it.
 * Best-effort; a stale lock self-expires.
 */
export async function releaseBroadcastDelivery(
  db: SupabaseClient,
  lock: BroadcastDeliveryLock
): Promise<void> {
  const { error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: null })
    .eq('id', lock.broadcastId)
    .eq('account_id', lock.accountId)
    .eq('delivery_locked_at', lock.heldAt);
  if (error) {
    console.error('[broadcast-resume] release failed:', error.code);
  }
}

export interface ResumePlan {
  plan: BroadcastPlan;
  /** In-scope recipients left over after the per-request cap. */
  remaining: number;
  /**
   * In-scope rows that can never send because their contact has no
   * usable phone. Stamped 'failed' by {@link planBroadcastResume} so
   * they stop blocking the broadcast's terminal status.
   */
  unsendable: number;
  /** In-scope rows stamped 'failed' because the contact opted out. */
  optedOut: number;
}

interface RecipientRow {
  id: string;
  contact_id: string;
  template_params: unknown;
  contact: ContactFields | ContactFields[] | null;
}

interface ContactFields {
  phone?: string | null;
  opted_out_at?: string | null;
}

/** Supabase renders an embedded to-one join as an object or a 1-array. */
function contactOf(row: RecipientRow): ContactFields | null {
  return (Array.isArray(row.contact) ? row.contact[0] : row.contact) ?? null;
}

function contactPhone(row: RecipientRow): string | null {
  return contactOf(row)?.phone ?? null;
}

/**
 * Build a {@link BroadcastPlan} for the recipients of an existing
 * broadcast that still need sending.
 *
 * Params come off the recipient rows (frozen at plan time by migration
 * 038) rather than being re-resolved from contact data, so a resume
 * sends what the original pass would have sent even if the contact has
 * been edited since.
 *
 * Throws {@link BroadcastError}; the route maps it.
 */
export async function planBroadcastResume(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  scope: ResumeScope
): Promise<ResumePlan> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id, status, template_name, template_language, header_media_url')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bcError || !broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }

  const statuses = scopeStatuses(scope);
  const sendable: RecipientRow[] = [];
  const unsendable: string[] = [];
  const optedOut: string[] = [];
  let inScopeCount: number | null = null;
  let scanned = 0;

  for (
    let page = 0;
    page < RESUME_MAX_SCAN_PAGES && sendable.length < RESUME_MAX_PER_REQUEST;
    page++
  ) {
    const from = page * RESUME_MAX_PER_REQUEST;
    const {
      data: rawRows,
      count,
      error: recError,
    } = await db
      .from('broadcast_recipients')
      .select('id, contact_id, template_params, contact:contacts(phone, opted_out_at)', {
        count: 'exact',
      })
      .eq('broadcast_id', broadcastId)
      .in('status', statuses)
      // No scope resends a message the customer may already have, or one to
      // a recipient who opted out.
      .or(
        `error_message.is.null,error_message.not.in.(${UNKNOWN_DELIVERY_ERROR},${OPTED_OUT_ERROR})`
      )
      // Oldest first, so repeated capped passes chew through the backlog
      // in a stable order instead of re-picking the same slice.
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + RESUME_MAX_PER_REQUEST - 1);

    if (recError) {
      console.error('[broadcast-resume] recipient load failed:', recError.code);
      throw new BroadcastError('internal', 'Failed to load recipients', 500);
    }

    const rows = (rawRows ?? []) as RecipientRow[];
    if (page === 0) inScopeCount = count ?? null;
    scanned += rows.length;

    // A recipient whose contact has no usable phone can never send. Stamp
    // it failed now: leaving it 'pending' would keep the broadcast in
    // 'sending' forever, which is the very symptom being fixed.
    for (const row of rows) {
      const sanitized = sanitizePhoneForMeta(contactPhone(row) ?? '');
      if (contactOf(row)?.opted_out_at) optedOut.push(row.id);
      else if (isValidE164(sanitized)) sendable.push(row);
      else unsendable.push(row.id);
    }

    if (rows.length < RESUME_MAX_PER_REQUEST) break;
  }

  for (const ids of chunk(unsendable)) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: 'No valid phone number on contact',
      })
      .in('id', ids);
  }

  for (const ids of chunk(optedOut)) {
    await db
      .from('broadcast_recipients')
      .update({ status: 'failed', error_message: OPTED_OUT_ERROR })
      .in('id', ids);
  }

  const slice = sendable.slice(0, RESUME_MAX_PER_REQUEST);
  const unloaded = Math.max(0, (inScopeCount ?? scanned) - scanned);
  const remaining = sendable.length - slice.length + unloaded;

  if (slice.length === 0 && remaining === 0) {
    // No pass will run to settle a campaign whose last rows were just failed,
    // or a stopped one with no one left.
    const stopped = broadcast.status === 'failed';
    if (stopped || optedOut.length + unsendable.length > 0) {
      await finalizeBroadcastStatus(
        db,
        accountId,
        broadcastId,
        stopped ? 'failed' : 'sending'
      );
    }
    const refusal = new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'This broadcast has no failed recipients to retry'
        : 'This broadcast has no recipients left to send',
      400
    );
    refusal.optedOut = optedOut.length;
    throw refusal;
  }

  const { data: config, error: configError } = await supabaseAdmin()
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

  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    broadcast.template_name,
    broadcast.template_language,
    config.waba_id
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
      500
    );
  }

  const plan: BroadcastPlan = {
    broadcastId,
    accountId,
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
    templateRow: resolvedTemplate.row,
    // Browser-writable: the send signs it only if this account owns it.
    headerMediaUrl: broadcast.header_media_url ?? undefined,
    planned: slice.map((row) => ({
      recipientRowId: row.id,
      contactId: row.contact_id,
      phone: sanitizePhoneForMeta(contactPhone(row) ?? ''),
      params: Array.isArray(row.template_params)
        ? row.template_params.filter((p): p is string => typeof p === 'string')
        : [],
    })),
    rejected: 0,
  };

  return {
    plan,
    remaining,
    unsendable: unsendable.length,
    optedOut: optedOut.length,
  };
}

/**
 * Put the broadcast back into `sending` for the duration of the pass,
 * so the detail page reads as in-flight rather than as a finished
 * campaign that is quietly still working.
 */
export async function markBroadcastSending(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  await db
    .from('broadcasts')
    .update({ status: 'sending', updated_at: new Date().toISOString() })
    .eq('id', broadcastId);
}
