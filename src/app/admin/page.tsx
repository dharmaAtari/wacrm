import { redirect } from 'next/navigation'

import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminHome() {
  try {
    await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  redirect('/admin/organizations')
}
