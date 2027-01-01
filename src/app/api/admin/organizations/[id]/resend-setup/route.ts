import { NextResponse } from 'next/server'

import {
  parseEmptyBody,
  parseOrganizationId,
  resendSetupEmail,
} from '@/lib/admin/organization-detail'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
import { getT } from '@/lib/i18n/translate'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const t = getT('Api.admin.organizations')

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin({ role: 'owner' })
    assertSameOriginJson(request)

    const limit = checkRateLimit(`admin:resendSetup:${admin.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = parseOrganizationId((await params).id)
    parseEmptyBody(await request.json().catch(() => null))

    // Whoever asks, one owner's inbox gets only so many of these.
    const perOrganization = checkRateLimit(
      `admin:resendSetup:org:${id}`,
      RATE_LIMITS.adminResendSetup,
    )
    if (!perOrganization.success) return rateLimitResponse(perOrganization)

    if (!(await resendSetupEmail(admin, id, requestMeta(request)))) {
      return NextResponse.json(
        { error: t('resendFailed'), code: 'email_failed' },
        { status: 502 },
      )
    }
    return NextResponse.json({ sent: true })
  } catch (err) {
    return adminErrorResponse(err)
  }
}
