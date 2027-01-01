// ============================================================
// Reading and wording a plan refusal — pure, safe in the
// browser. The server side of it is in `limits.ts`.
// ============================================================

import { getT } from '@/lib/i18n/translate'

const MESSAGE_KEYS = {
  plan_limit_contacts: 'contacts',
  plan_limit_users: 'users',
  plan_limit_automations: 'automations',
  plan_limit_broadcast_recipients: 'broadcasts',
} as const

export type PlanLimitCode = keyof typeof MESSAGE_KEYS

/** The limit a database error refused on, or null for any other error. */
export function planLimitCode(error: unknown): PlanLimitCode | null {
  if (!error || typeof error !== 'object') return null
  const { message, hint } = error as { message?: unknown; hint?: unknown }
  return (
    (Object.keys(MESSAGE_KEYS) as PlanLimitCode[]).find(
      (code) => message === code || hint === code,
    ) ?? null
  )
}

export function planLimitMessage({
  code,
  limit,
}: {
  code: PlanLimitCode
  limit: number | null
  used?: number | null
}): string {
  const t = getT('LibErrors.planLimit')
  const key = MESSAGE_KEYS[code]
  return limit === null ? t(`${key}Unknown`) : t(key, { limit })
}

/** Storage is refused by the upload policies, which give no code of their own. */
export function storageLimitMessage(limitBytes: number): string {
  return getT('LibErrors.planLimit')('storage', { limit: limitBytes / 1048576 })
}

/** The refusal before a campaign is written, with what would still fit. */
export function broadcastQuotaMessage(limit: number | null, remaining: number): string {
  const refusal = planLimitMessage({ code: 'plan_limit_broadcast_recipients', limit })
  return `${refusal} ${getT('LibErrors.planLimit')('broadcastsRemaining', { remaining })}`
}
