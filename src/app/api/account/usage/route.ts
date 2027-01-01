import { NextResponse } from 'next/server'

import { loadAccountUsage } from '@/lib/account-state/usage-load'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { supabaseAdmin } from '@/lib/supabase/admin'

/**
 * How much of the plan the caller's account has used. Any role, and readable
 * like the other read routes. It takes nothing from the request: the account
 * is the session's.
 */
export async function GET() {
  try {
    const { accountId, userId } = await requireRole('viewer')
    const limit = checkRateLimit(
      `account-usage:${accountId}:${userId}`,
      RATE_LIMITS.accountUsage,
    )
    if (!limit.success) return rateLimitResponse(limit)
    return NextResponse.json(await loadAccountUsage(supabaseAdmin(), accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
