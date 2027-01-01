import type { Metadata } from 'next'

import { AdminShell } from '@/components/admin/admin-shell'

// No check here on purpose: a layout does not run on every navigation, so each
// page checks for itself. No loading.tsx either, which would answer before the
// page's check has run.
export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <AdminShell>{children}</AdminShell>
}
