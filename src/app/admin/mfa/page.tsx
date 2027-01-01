import { MfaSetup } from '@/components/admin/mfa-setup'
import { refuseAdminPage } from '@/lib/admin/page-refusal'
import {
  MfaRequiredError,
  requirePlatformAdmin,
  requirePlatformAdminEnrolment,
} from '@/lib/auth/platform-admin'

export default async function AdminMfaPage() {
  try {
    await requirePlatformAdminEnrolment()
  } catch (err) {
    refuseAdminPage(err)
  }

  // Whether the code is fresh, by the same rule as every other admin page. A
  // missing or old code is asked for here, never redirected to.
  let fresh = false
  try {
    await requirePlatformAdmin()
    fresh = true
  } catch (err) {
    if (!(err instanceof MfaRequiredError)) refuseAdminPage(err)
  }

  return <MfaSetup fresh={fresh} />
}
