'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { AlertTriangle } from '@/components/icons'
import type { ChangeErrorKey } from '@/lib/admin/organization-actions'

/** A refusal, inside the modal that asked for the change. */
export function AlertLine({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <AlertTriangle className="mt-px size-5 shrink-0" />
      <p>{children}</p>
    </div>
  )
}

/** Why a change to an organization was refused. */
export function ErrorAlert({ error }: { error: ChangeErrorKey }) {
  const t = useTranslations('Admin.organizations.errors')

  return <AlertLine>{t(error)}</AlertLine>
}
