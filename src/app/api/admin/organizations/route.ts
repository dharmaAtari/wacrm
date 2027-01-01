import { NextResponse } from 'next/server'

import {
  createOrganization,
  listOrganizations,
  parseCreateOrganization,
} from '@/lib/admin/organizations'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
import { getT } from '@/lib/i18n/translate'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const t = getT('Api.admin.organizations')

export async function GET(request: Request) {
  try {
    const admin = await requirePlatformAdmin()
    const params = new URL(request.url).searchParams

    const { items, nextCursor } = await listOrganizations(admin, {
      search: params.get('search') ?? undefined,
      cursor: params.get('cursor') ?? undefined,
      status: params.get('status') ?? undefined,
      plan: params.get('plan') ?? undefined,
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
    return adminErrorResponse(err)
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
    return adminErrorResponse(err)
  }
}
