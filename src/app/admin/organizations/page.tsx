import { Organizations } from '@/components/admin/organizations'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminOrganizationsPage() {
  let admin
  try {
    admin = await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  // The route checks the role again; this only decides whether to offer it.
  return <Organizations canCreate={admin.role === 'owner'} />
}
