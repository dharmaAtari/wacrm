// ============================================================
// POST /api/whatsapp/broadcast/[id]/resume  
//
// Delivers the recipients of an existing broadcast that still need
// sending, server-side. Three things use it:
//
//   - "Resume" on a campaign abandoned when its browser tab closed
//     mid-send (the wizard drives the initial fan-out from the tab).
//   - "Retry failed" — the reporter's ask.
//   - Both at once (`scope: 'all'`).
//
// Responds 202 as soon as the pass is claimed and planned; the fan-out
// runs in `after()`. Poll the broadcast row for progress, same as the
// public API's create endpoint.
// ============================================================

import { NextResponse } from 'next/server';
import { after } from 'next/server';

import { requireWritable, toErrorResponse } from '@/lib/auth/account';
import {
  BroadcastError,
  deliverBroadcast,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
  renewBroadcastDelivery,
  RESUME_SCOPES,
  type BroadcastDeliveryLock,
  type ResumeScope,
} from '@/lib/whatsapp/broadcast-resume';
import {
  releaseBroadcastQuota,
  reserveBroadcastQuota,
} from '@/lib/whatsapp/broadcast-quota';
import { loadPlanLimit, planLimitResponse } from '@/lib/account-state/limits';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { errorForLog } from '@/lib/errors'

const t = getT('Api');

// The fan-out below is sequential over up to 1 000 recipients.
export const maxDuration = 300;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let held: BroadcastDeliveryLock | null = null;
  // Gives back a reservation that no delivery pass took over.
  let unreserve: (() => Promise<void>) | null = null;

  try {
    // Same gate as the batch send endpoint: running a broadcast is a
    // write, and viewers are read-only. Resuming is no different — it
    // puts real messages on real phones.
    const { supabase, accountId, userId } = await requireWritable('agent');

    const limit = checkRateLimit(
      `broadcast-resume:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const scope: ResumeScope = RESUME_SCOPES.includes(body?.scope)
      ? body.scope
      : 'pending';

    // Claim BEFORE planning. Two clicks on Resume, or a click while an
    // earlier pass is still running, would otherwise both build a plan
    // from the same 'pending' rows and message everyone twice — and a
    // WhatsApp message cannot be recalled. The claim is one conditional
    // UPDATE, so exactly one caller wins.
    const lock = await claimBroadcastDelivery(supabase, accountId, id);
    if (!lock) {
      // The claim also fails for an id this account does not have, which
      // must not read as a campaign of its own that is busy.
      const { data: own, error: ownError } = await supabase
        .from('broadcasts')
        .select('id')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle();
      // 22P02: the id is not a uuid, so there is no such broadcast.
      if (ownError && ownError.code !== '22P02') {
        console.error('[broadcast-resume] lookup failed:', ownError.code);
        return NextResponse.json(
          { error: t('common.internalServerError') },
          { status: 500 }
        );
      }
      if (!own) {
        return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
      }
      return NextResponse.json(
        {
          error:
            t('broadcast.alreadyRunning'),
        },
        { status: 409 }
      );
    }
    held = lock;

    const { plan, remaining, unsendable, optedOut } = await planBroadcastResume(
      supabase,
      accountId,
      id,
      scope
    );

    // Service-role client for the quota and the fan-out: the latter
    // outlives the request, and every id in the plan was already
    // resolved through an account-scoped read above.
    const admin = supabaseAdmin();

    // Every recipient is charged here, whatever the scope: rows the
    // browser inserted were never reserved, and a retry counts again.
    // A pass can hold none (remaining only), and there is no reserving 0.
    const count = plan.planned.length;
    if (count > 0) {
      const period = await reserveBroadcastQuota(admin, accountId, count);
      if (period === null) {
        await releaseBroadcastDelivery(admin, lock);
        return planLimitResponse(
          await loadPlanLimit(admin, accountId, 'plan_limit_broadcast_recipients')
        );
      }
      plan.quotaPeriod = period;
      unreserve = () => releaseBroadcastQuota(admin, accountId, period, count);
    }

    await markBroadcastSending(supabase, id);

    after(async () => {
      try {
        await deliverBroadcast(admin, plan, () =>
          renewBroadcastDelivery(admin, lock)
        );
      } catch (err) {
        console.error(
          '[broadcast-resume] delivery threw:',
          errorForLog(err)
        );
        // Don't leave it mid-flight — settle whatever did land.
        await finalizeBroadcastStatus(admin, accountId, id).catch(() => {});
      } finally {
        await releaseBroadcastDelivery(admin, lock);
      }
    });
    // Lock and reservation now belong to the after() block.
    held = null;
    unreserve = null;

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        scope,
        resuming: plan.planned.length,
        // > 0 when the backlog exceeded one pass's cap; the UI offers
        // Resume again rather than silently dropping them.
        remaining,
        // Recipients stamped failed up front for want of a phone number.
        unsendable,
        // And those dropped because they opted out.
        opted_out: optedOut,
      },
      { status: 202 }
    );
  } catch (error) {
    // Planning failed after the claim — release it, or the campaign is
    // locked out of resuming until the staleness window expires.
    await unreserve?.();
    if (held) {
      await releaseBroadcastDelivery(supabaseAdmin(), held).catch(() => {});
    }
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          ...(error.optedOut === undefined ? {} : { opted_out: error.optedOut }),
        },
        { status: error.status }
      );
    }
    console.error('Error in broadcast resume POST:', errorForLog(error));
    return toErrorResponse(error);
  }
}
