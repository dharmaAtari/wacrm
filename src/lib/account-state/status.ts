// ============================================================
// Account status rules — pure, no I/O.
//
// Mirrors the database gate of migrations 077 and 078:
// `can_write_account` allows trial, active and past_due, and
// `is_account_member` refuses cancelled. A status that is
// missing or not in the list is neither writable nor readable.
// ============================================================

import type { AccountLifecycleStatus } from '@/types'

/** Why a request is refused; the `code` of the 403 answer. */
export type AccountRefusalCode =
  | 'account_pending'
  | 'account_suspended'
  | 'account_cancelled'

/** The message of each code, under `LibErrors.auth`. */
export const STATE_MESSAGE_KEYS: Record<AccountRefusalCode, string> = {
  account_pending: 'accountPending',
  account_suspended: 'accountSuspended',
  account_cancelled: 'accountCancelled',
}

interface Rule {
  writable: boolean
  readable: boolean
  refusal: AccountRefusalCode | null
}

const OPEN: Rule = { writable: true, readable: true, refusal: null }
const WAITING: Rule = { writable: false, readable: true, refusal: 'account_pending' }

const RULES: Record<AccountLifecycleStatus, Rule> = {
  created: WAITING,
  pending: WAITING,
  trial: OPEN,
  active: OPEN,
  past_due: OPEN,
  suspended: { writable: false, readable: true, refusal: 'account_suspended' },
  cancelled: { writable: false, readable: false, refusal: 'account_cancelled' },
}

const UNKNOWN: Rule = { writable: false, readable: false, refusal: 'account_suspended' }

function ruleFor(status: string | null | undefined): Rule {
  return status && Object.hasOwn(RULES, status)
    ? RULES[status as AccountLifecycleStatus]
    : UNKNOWN
}

/** Whether the account may change data or send. */
export function isWritable(status: string | null | undefined): boolean {
  return ruleFor(status).writable
}

/** Whether the account may read its own data. */
export function isReadable(status: string | null | undefined): boolean {
  return ruleFor(status).readable
}

/** The code a refused write answers with, or null when writes are allowed. */
export function writeRefusalCode(
  status: string | null | undefined,
): AccountRefusalCode | null {
  return ruleFor(status).refusal
}
