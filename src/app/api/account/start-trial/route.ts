import { NextResponse } from 'next/server'

import { ForbiddenError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * The owner's first visit starts the trial (decision 0003, item 7). Owner
 * only. `start_trial_if_created` runs as the caller, takes the account from
 * the session and moves only `created`; any other status comes back as it is.
 */
export async function POST() {
  try {
    // Not requireWritable: a `created` account may not write yet.
    const ctx = await requireRole('owner')

    const limit = checkRateLimit(`admin:startTrial:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { data, error } = await ctx.supabase.rpc('start_trial_if_created')
    if (error) throw new Error(`start_trial_if_created failed: ${error.code}`)
    // No status means the database found no account this caller owns.
    if (!data) throw new ForbiddenError()

    return NextResponse.json({ status: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}
