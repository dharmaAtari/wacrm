'use client'

import { useTranslations } from 'next-intl'

import { AlertTriangle } from '@/components/icons'
import type { ChangeErrorKey } from '@/lib/admin/organization-actions'

/** Why a change was refused, inside the modal that asked for it. */
export function ErrorAlert({ error }: { error: ChangeErrorKey }) {
  const t = useTranslations('Admin.organizations.errors')

  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <AlertTriangle className="mt-px size-5 shrink-0" />
      <p>{t(error)}</p>
    </div>
  )
}
