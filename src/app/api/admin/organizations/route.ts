import { NextResponse } from 'next/server'

import {
  createOrganization,
  listOrganizations,
  OrganizationError,
  parseCreateOrganization,
  type OrganizationErrorCode,
} from '@/lib/admin/organizations'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account'
import {
  MfaRequiredError,
  NotFoundError,
  requirePlatformAdmin,
} from '@/lib/auth/platform-admin'
import { getT } from '@/lib/i18n/translate'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const t = getT('Api.admin.organizations')

const MESSAGE_KEYS: Record<OrganizationErrorCode, string> = {
  invalid: 'invalid',
  email_in_use: 'emailInUse',
  slug_taken: 'slugTaken',
  slug_reserved: 'slugReserved',
  new_orgs_paused: 'newOrgsPaused',
}

/** The admin errors, which `toErrorResponse` does not know. */
function errorResponse(err: unknown): NextResponse {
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

export async function GET(request: Request) {
  try {
    const admin = await requirePlatformAdmin()
    const params = new URL(request.url).searchParams

    const { items, nextCursor } = await listOrganizations(admin, {
      search: params.get('search') ?? undefined,
      cursor: params.get('cursor') ?? undefined,
    })

    return NextResponse.json({
      items: items.map(({ planId, ownerEmail, createdAt, trialEndsAt, ...item }) => ({
        ...item,
        plan_id: planId,
        owner_email: ownerEmail,
        created_at: createdAt,
        trial_ends_at: trialEndsAt,
      })),
      next_cursor: nextCursor,
    })
  } catch (err) {
    return errorResponse(err)
  }
}

export async function POST(request: Request) {
  try {
    // The admin check comes first: anyone else gets 404, whatever they sent.
    const admin = await requirePlatformAdmin({ role: 'owner' })
    assertSameOriginJson(request)

    const limit = checkRateLimit(`admin:createOrganization:${admin.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    // A body that is not JSON fails validation like any other.
    const input = parseCreateOrganization(await request.json().catch(() => null))
    const { setupEmailSent, ...created } = await createOrganization(
      admin,
      input,
      requestMeta(request),
    )

    // The organization exists either way; only the email is to be sent again.
    if (!setupEmailSent) {
      return NextResponse.json(
        { error: t('emailFailed'), code: 'email_failed', ...created },
        { status: 502 },
      )
    }
    return NextResponse.json({ ...created, setup_email_sent: true }, { status: 201 })
  } catch (err) {
    return errorResponse(err)
  }
}
