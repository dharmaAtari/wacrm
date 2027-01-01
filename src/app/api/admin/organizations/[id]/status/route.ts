import { NextResponse } from 'next/server'

import {
  parseOrganizationId,
  parseStatusChange,
  setOrganizationStatus,
} from '@/lib/admin/organization-detail'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin({ role: 'owner' })
    assertSameOriginJson(request)

    const limit = checkRateLimit(`admin:organizationStatus:${admin.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = parseOrganizationId((await params).id)
    const change = parseStatusChange(await request.json().catch(() => null))
    const status = await setOrganizationStatus(admin, id, change, requestMeta(request))

    return NextResponse.json({ status })
  } catch (err) {
    return adminErrorResponse(err)
  }
}
