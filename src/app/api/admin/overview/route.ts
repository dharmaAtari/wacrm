import { NextResponse } from 'next/server'

import { getOverview } from '@/lib/admin/platform'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export async function GET() {
  try {
    const admin = await requirePlatformAdmin()

    return NextResponse.json(await getOverview(admin))
  } catch (err) {
    return adminErrorResponse(err)
  }
}
