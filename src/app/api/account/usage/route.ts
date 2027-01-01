import { NextResponse } from 'next/server'

import { loadAccountUsage } from '@/lib/account-state/usage-load'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/supabase/admin'

/**
 * How much of the plan the caller's account has used. Any role, and readable
 * like the other read routes. It takes nothing from the request: the account
 * is the session's.
 */
export async function GET() {
  try {
    const { accountId } = await requireRole('viewer')
    return NextResponse.json(await loadAccountUsage(supabaseAdmin(), accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
