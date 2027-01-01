// What an admin page does when its check refuses. Server-only. The check
// itself stays in each page file, where src/guards/ looks for it.

import { notFound, redirect } from 'next/navigation'

import { MfaRequiredError, NotFoundError } from '@/lib/auth/platform-admin'

export function refuseAdminPage(err: unknown): never {
  if (err instanceof NotFoundError) notFound()
  if (err instanceof MfaRequiredError) redirect('/admin/mfa')
  throw err
}
