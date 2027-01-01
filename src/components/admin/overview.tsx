'use client'

import { useTranslations } from 'next-intl'

import { PageHeader } from '@/components/layout/page-header'
import type { Load, Overview as OverviewData } from '@/lib/admin/platform-views'
import { STATUSES } from '@/lib/admin/organization-form'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'

import { LoadState, StaleNotice } from './data-state'
import { useAdminData } from './use-admin-data'

const formatDate = (timestamp: string) =>
  new Date(timestamp).toLocaleDateString(APP_FORMAT_LOCALE ?? 'en-US', { dateStyle: 'medium' })

function ShortList({
  title,
  empty,
  items,
}: {
  title: string
  empty: string
  items: { id: string; name: string; date: string | null }[]
}) {
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
      <h2 className="text-base font-semibold">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {items.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 break-words">{item.name}</span>
              <span className="shrink-0 text-muted-foreground">
                {item.date ? formatDate(item.date) : '—'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function OverviewView({
  view,
  onRetry,
}: {
  view: Load<OverviewData>
  onRetry: () => void
}) {
  const t = useTranslations('Admin.overview')
  const tStatus = useTranslations('Admin.organizations.status')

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
  const { by_status, trials_ending_7d, past_due } = view.data

  return (
    <div className="space-y-4">
      {view.stale ? <StaleNotice onRetry={onRetry} /> : null}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {STATUSES.map((status) => (
          <div key={status} className="rounded-lg border border-border bg-card p-4">
            <dt className="text-xs text-muted-foreground">{tStatus(status)}</dt>
            <dd className="text-2xl font-semibold">{by_status[status] ?? 0}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-3 lg:grid-cols-2">
        <ShortList
          title={t('trialsTitle')}
          empty={t('trialsEmpty')}
          items={trials_ending_7d.map((row) => ({ ...row, date: row.trial_ends_at }))}
        />
        <ShortList
          title={t('pastDueTitle')}
          empty={t('pastDueEmpty')}
          items={past_due.map((row) => ({ ...row, date: row.grace_ends_at }))}
        />
      </div>
    </div>
  )
}

export function Overview() {
  const t = useTranslations('Admin.overview')
  const { view, retry } = useAdminData<OverviewData>('/api/admin/overview')

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} description={t('description')} />
      <OverviewView view={view} onRetry={retry} />
    </div>
  )
}
