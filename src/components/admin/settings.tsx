'use client'

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Pencil } from '@/components/icons'
import { CommandBar, PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import { ratePercent, type Load, type PlatformSettings } from '@/lib/admin/platform-views'

import { LoadState, StaleNotice } from './data-state'
import { SettingsEditDialog } from './settings-edit-dialog'
import { useAdminData } from './use-admin-data'

function Section({ title, rows }: { title: string; rows: [string, ReactNode][] }) {
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
      <h2 className="text-base font-semibold">{title}</h2>
      <dl className="grid grid-cols-1 gap-x-4 text-sm sm:grid-cols-[14rem_1fr] sm:gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mb-2 break-words whitespace-pre-line sm:mb-0">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function SettingsView({
  view,
  canManage,
  onEdit,
  onRetry,
}: {
  view: Load<PlatformSettings>
  canManage: boolean
  onEdit: (settings: PlatformSettings) => void
  onRetry: () => void
}) {
  const t = useTranslations('Admin.settings')

  if (view.kind !== 'ready') {
    return (
      <LoadState
        kind={view.kind}
        loading={t('loading')}
        errorTitle={t('loadErrorTitle')}
        onRetry={onRetry}
      />
    )
  }
  const settings = view.data
  const text = (value: string | null) => value || t('notSet')

  return (
    <div className="space-y-4">
      {view.stale ? <StaleNotice onRetry={onRetry} /> : null}
      {canManage ? (
        <CommandBar>
          <Button variant="command" onClick={() => onEdit(settings)}>
            <Pencil />
            {t('edit')}
          </Button>
        </CommandBar>
      ) : null}
      <Section
        title={t('sections.seller')}
        rows={[
          [t('fields.seller_name'), text(settings.seller_name)],
          [t('fields.seller_address'), text(settings.seller_address)],
          [t('fields.seller_state_code'), text(settings.seller_state_code)],
          [t('fields.support_email'), text(settings.support_email)],
        ]}
      />
      <Section
        title={t('sections.tax')}
        rows={[
          [t('fields.gst_registered'), t(settings.gst_registered ? 'yes' : 'no')],
          [t('fields.seller_gstin'), text(settings.seller_gstin)],
          [t('fields.gst_rate'), `${ratePercent(settings.gst_rate_bp)}%`],
          [t('fields.sac_code'), text(settings.sac_code)],
          [t('fields.invoice_prefix'), settings.invoice_prefix],
        ]}
      />
      <Section
        title={t('sections.signups')}
        rows={[
          [t('fields.new_orgs'), t(settings.new_orgs_paused ? 'paused' : 'open')],
        ]}
      />
    </div>
  )
}

export function Settings({ canManage }: { canManage: boolean }) {
  const t = useTranslations('Admin.settings')
  const { view, load, retry } = useAdminData<PlatformSettings>('/api/admin/settings')
  // The values as they were when the modal opened, which the changes are from.
  const [editing, setEditing] = useState<PlatformSettings | null>(null)

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} description={t('description')} />
      <SettingsView view={view} canManage={canManage} onEdit={setEditing} onRetry={retry} />
      {editing ? (
        <SettingsEditDialog
          settings={editing}
          onClose={() => setEditing(null)}
          onChanged={load}
        />
      ) : null}
    </div>
  )
}
