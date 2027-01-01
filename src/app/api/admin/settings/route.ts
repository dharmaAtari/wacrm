import { NextResponse } from 'next/server'

import { getSettings, parseSettingsPatch, updateSettings } from '@/lib/admin/platform'
import { assertSameOriginJson, requestMeta } from '@/lib/admin/request'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

export async function GET() {
  try {
    const admin = await requirePlatformAdmin()

    return NextResponse.json(await getSettings(admin))
  } catch (err) {
    return adminErrorResponse(err)
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requirePlatformAdmin({ role: 'owner' })
    assertSameOriginJson(request)

    const limit = checkRateLimit(`admin:updateSettings:${admin.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const patch = parseSettingsPatch(await request.json().catch(() => null))
    await updateSettings(admin, patch, requestMeta(request))

    return NextResponse.json({ ok: true })
  } catch (err) {
    return adminErrorResponse(err)
  }
}
