import { Settings } from '@/components/admin/settings'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminSettingsPage() {
  let admin
  try {
    admin = await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  // The route checks the role again; this only decides whether to offer it.
  return <Settings canManage={admin.role === 'owner'} />
}
