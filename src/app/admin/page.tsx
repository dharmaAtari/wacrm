import { Overview } from '@/components/admin/overview'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminHome() {
  try {
    await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  return <Overview />
}
