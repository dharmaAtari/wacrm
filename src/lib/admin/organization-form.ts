// What the "New organization" form and the list decide in the browser.

const SLUG_MAX = 40

/** A slug to start from, which the admin may change. */
export function suggestSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, SLUG_MAX)
    .replace(/-$/, '')
}

const ERROR_KEYS = {
  invalid: 'invalid',
  email_in_use: 'emailInUse',
  slug_taken: 'slugTaken',
  slug_reserved: 'slugReserved',
  new_orgs_paused: 'newOrgsPaused',
  forbidden: 'forbidden',
  not_found: 'notAllowed',
} as const

export type CreateErrorKey =
  | (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS]
  | 'rateLimited'
  | 'network'
  | 'unknown'

export type CreateOutcome =
  | { kind: 'created' }
  | { kind: 'emailFailed' }
  | { kind: 'mfa' }
  | { kind: 'error'; key: CreateErrorKey; fields: string[] }

/** What `POST /api/admin/organizations` answered, as the screen shows it. */
export function createOutcome(status: number, body: unknown): CreateOutcome {
  const raw = (typeof body === 'object' && body ? body : {}) as {
    code?: unknown
    fields?: unknown
  }
  if (status === 201) return { kind: 'created' }
  if (raw.code === 'email_failed') return { kind: 'emailFailed' }
  if (raw.code === 'mfa_required') return { kind: 'mfa' }

  const key: CreateErrorKey =
    status === 429
      ? 'rateLimited'
      : typeof raw.code === 'string' && Object.hasOwn(ERROR_KEYS, raw.code)
        ? ERROR_KEYS[raw.code as keyof typeof ERROR_KEYS]
        : 'unknown'
  const fields = Array.isArray(raw.fields)
    ? raw.fields.filter((field): field is string => typeof field === 'string')
    : []
  return { kind: 'error', key, fields }
}

export const STATUSES = [
  'created', 'pending', 'trial', 'active', 'past_due', 'suspended', 'cancelled',
] as const

/** The message key under `Admin.organizations.status`. */
export function statusLabelKey(status: string): (typeof STATUSES)[number] | 'unknown' {
  return STATUSES.find((known) => known === status) ?? 'unknown'
}
