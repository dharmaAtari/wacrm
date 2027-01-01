import { NextResponse } from 'next/server'

import { listAuditLog } from '@/lib/admin/platform'
import { adminErrorResponse } from '@/lib/admin/route-errors'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export async function GET(request: Request) {
  try {
    const admin = await requirePlatformAdmin()
    const params = new URL(request.url).searchParams

    return NextResponse.json(
      await listAuditLog(admin, {
        accountId: params.get('account_id') ?? undefined,
        action: params.get('action') ?? undefined,
        cursor: params.get('cursor') ?? undefined,
      }),
    )
  } catch (err) {
    return adminErrorResponse(err)
  }
}
