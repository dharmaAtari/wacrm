import { NextResponse } from 'next/server'

import {
  getOrganization,
  parseOrganizationId,
  parseOrganizationPatch,
  updateOrganization,
} from '@/lib/admin/organization-detail'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

type Context = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: Context) {
  try {
    const admin = await requirePlatformAdmin()
    const id = parseOrganizationId((await params).id)

    return NextResponse.json(await getOrganization(admin, id))
  } catch (err) {
    return adminErrorResponse(err)
  }
}

export async function PATCH(request: Request, { params }: Context) {
  try {
    const admin = await requirePlatformAdmin({ role: 'owner' })
    assertSameOriginJson(request)

    const limit = checkRateLimit(`admin:updateOrganization:${admin.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = parseOrganizationId((await params).id)
    const patch = parseOrganizationPatch(await request.json().catch(() => null))
    await updateOrganization(admin, id, patch, requestMeta(request))

    return NextResponse.json({ ok: true })
  } catch (err) {
    return adminErrorResponse(err)
  }
}
