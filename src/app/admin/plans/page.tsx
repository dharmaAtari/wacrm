import { Plans } from '@/components/admin/plans'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminPlansPage() {
  let admin
  try {
    admin = await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  // The route checks the role again; this only decides whether to offer it.
  return <Plans canManage={admin.role === 'owner'} />
}
