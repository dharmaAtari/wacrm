// How every route under /api/admin answers what went wrong. Server-only.

import { NextResponse } from 'next/server'

import { ForbiddenError, toErrorResponse } from '@/lib/auth/account'
import { MfaRequiredError, NotFoundError } from '@/lib/auth/platform-admin'
import { getT } from '@/lib/i18n/translate'

import { OrganizationError, type OrganizationErrorCode } from './organizations'

const t = getT('Api.admin.organizations')

const MESSAGE_KEYS: Record<OrganizationErrorCode, string> = {
  invalid: 'invalid',
  email_in_use: 'emailInUse',
  slug_taken: 'slugTaken',
  slug_reserved: 'slugReserved',
  new_orgs_paused: 'newOrgsPaused',
  invalid_transition: 'invalidTransition',
  account_belongs_to_platform_admin: 'platformAdminOrganization',
  owner_already_active: 'ownerAlreadyActive',
  not_provisioned: 'notProvisioned',
  internal_plan: 'internalPlan',
}

/** The admin errors, which `toErrorResponse` does not know. */
export function adminErrorResponse(err: unknown): NextResponse {
  const answer = (status: number, code: string, error: string, extra?: object) =>
    NextResponse.json({ error, code, ...extra }, { status })

  if (err instanceof NotFoundError) return answer(err.status, 'not_found', err.message)
  if (err instanceof MfaRequiredError) return answer(err.status, err.code, err.message)
  if (err instanceof ForbiddenError) return answer(err.status, 'forbidden', err.message)
  if (err instanceof OrganizationError) {
    return answer(err.status, err.code, t(MESSAGE_KEYS[err.code]), { fields: err.fields })
  }
  return toErrorResponse(err)
}
