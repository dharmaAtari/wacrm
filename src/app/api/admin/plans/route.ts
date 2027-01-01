import { NextResponse } from 'next/server'

import { listPlans } from '@/lib/admin/platform'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export async function GET() {
  try {
    const admin = await requirePlatformAdmin()

    return NextResponse.json({ items: await listPlans(admin) })
  } catch (err) {
    return adminErrorResponse(err)
  }
}
