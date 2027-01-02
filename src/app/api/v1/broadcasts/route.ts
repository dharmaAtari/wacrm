// ============================================================
// POST /api/v1/broadcasts — launch a template broadcast
// (scope: broadcasts:send).
//
// Body:
//   {
//     "name": "July promo",                 // optional label
//     "template_name": "promo_july",        // required, approved template
//     "template_language": "en_US",         // optional (default en_US)
//     "recipients": [                        // required, 1..1000
//       { "to": "+14155550123", "params": ["Jane"] },
//       { "to": "+14155550124" }
//     ]
//   }
//
// The broadcast + its recipient rows are persisted synchronously, then
// the Meta fan-out runs in `after()` so the request returns fast. Poll
// `GET /api/v1/broadcasts/{id}` for progress.
//
// Response (202):
//   { "data": { "broadcast_id", "status": "sending",
//               "total_recipients", "accepted", "rejected",
//               "duplicates", "opted_out" } }
// `opted_out` counts recipients left out, and not charged, because they
// have opted out. A request with nobody else left is a 400.
// `status` is "pending" when this request could not start the delivery.
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';

// The `after()` fan-out below sends to every recipient sequentially and
// runs within this route's max duration (the same constraint the
// webhook route documents). Give it headroom beyond the platform
// default so a modest batch isn't cut off mid-send — which would leave
// recipient rows 'pending' and the broadcast stuck 'sending'. This is a
// bound, not a guarantee: a near-cap (MAX_RECIPIENTS) audience can
// still exceed 60s, so very large sends should be split across
// requests. A durable queue/cron drain is the complete fix (follow-up).
export const maxDuration = 60;
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';
import {
  createBroadcast,
  deliverBroadcast,
  BroadcastError,
} from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  releaseBroadcastDelivery,
  renewBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';
import { releaseBroadcastQuota } from '@/lib/whatsapp/broadcast-quota';

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const templateName =
      typeof body.template_name === 'string' ? body.template_name : '';
    const recipients = Array.isArray(body.recipients) ? body.recipients : [];

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);

    const plan = await createBroadcast(ctx.supabase, ctx.accountId, auditUserId, {
      name: typeof body.name === 'string' ? body.name : null,
      templateName,
      templateLanguage:
        typeof body.template_language === 'string'
          ? body.template_language
          : null,
      recipients: recipients.map((r) => ({
        to: typeof r?.to === 'string' ? r.to : '',
        params: Array.isArray(r?.params) ? r.params : undefined,
      })),
    });

    // Take the delivery lock before the fan-out, so a Resume of this
    // broadcast cannot send to the same recipients while it runs. Not
    // getting it means nothing is sent from here; the recipients stay
    // 'pending' for a resume, and the response says so.
    // Nothing is sent then, so the reserved quota goes back too.
    const unreserve = async () => {
      if (plan.quotaPeriod) {
        await releaseBroadcastQuota(
          ctx.supabase,
          ctx.accountId,
          plan.quotaPeriod,
          plan.planned.length
        );
      }
    };
    const lock = await claimBroadcastDelivery(
      ctx.supabase,
      ctx.accountId,
      plan.broadcastId
    ).catch(async (err) => {
      await unreserve();
      throw err;
    });

    // Fan out after the response is sent. Uses the same service-role
    // client — no request-scoped auth needed for the Meta calls or
    // the account-scoped row updates.
    if (lock) {
      after(async () => {
        try {
          await deliverBroadcast(ctx.supabase, plan, () =>
            renewBroadcastDelivery(ctx.supabase, lock)
          );
        } finally {
          await releaseBroadcastDelivery(ctx.supabase, lock);
        }
      });
    } else {
      await unreserve();
      console.error(
        '[api/v1/broadcasts] delivery not claimed, nothing sent:',
        plan.broadcastId
      );
    }

    return ok(
      {
        broadcast_id: plan.broadcastId,
        status: lock ? 'sending' : 'pending',
        total_recipients: plan.planned.length,
        accepted: plan.planned.length,
        rejected: plan.rejected,
        duplicates: plan.duplicates,
        opted_out: plan.optedOut,
      },
      202
    );
  } catch (err) {
    if (err instanceof BroadcastError) {
      return fail(err.code, err.message, err.status);
    }
    if (err instanceof ContactError) {
      return fail(
        err.code ?? (err.status === 400 ? 'bad_request' : 'internal'),
        err.message,
        err.status
      );
    }
    return toApiErrorResponse(err);
  }
}
