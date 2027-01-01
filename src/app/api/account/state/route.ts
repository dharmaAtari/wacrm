import { NextResponse } from 'next/server'

import { buildAccountStateResponse, type AccountRow, type PlanRow } from '@/lib/account-state/view'
import { getCurrentAccountAnyState, toErrorResponse } from '@/lib/auth/account'

/**
 * The caller's account status, plan and limits. It answers in every status,
 * cancelled included: it is how the interface says why nothing else does.
 * Any role. It reads with the session client only, so row-level security
 * applies, and changes nothing.
 */
export async function GET() {
  try {
    const ctx = await getCurrentAccountAnyState()

    const account = await ctx.supabase
      .from('accounts')
      .select(
        'status, plan_id, trial_ends_at, grace_ends_at, current_period_end, suspended_reason, limit_overrides',
      )
      .eq('id', ctx.accountId)
      .maybeSingle()
    if (account.error || !account.data) {
      throw new Error(`Account state load failed: ${account.error?.code ?? 'no row'}`)
    }

    const plan = await ctx.supabase
      .from('plans')
      .select(
        'id, name, max_users, max_contacts, max_broadcast_recipients, max_active_automations, storage_mb, api_access',
      )
      .eq('id', account.data.plan_id)
      .maybeSingle()
    if (plan.error || !plan.data) {
      throw new Error(`Plan load failed: ${plan.error?.code ?? 'no row'}`)
    }

    return NextResponse.json(
      buildAccountStateResponse(account.data as AccountRow, plan.data as PlanRow),
    )
  } catch (err) {
    return toErrorResponse(err)
  }
}
