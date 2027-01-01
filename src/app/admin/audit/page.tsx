import { AuditLog } from '@/components/admin/audit-log'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import { requirePlatformAdmin } from '@/lib/auth/platform-admin'

export default async function AdminAuditPage() {
  try {
    await requirePlatformAdmin()
  } catch (err) {
    refuseAdminPage(err)
  }
  return <AuditLog />
}
