'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Coins } from '@/components/icons'
import { PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  PLAN_FLAGS,
  PLAN_LIMITS,
  UNLIMITED,
  type Load,
  type Plan,
} from '@/lib/admin/platform-views'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'

import { LoadState, StaleNotice } from './data-state'
import { PlanEditDialog } from './plan-edit-dialog'
import { useAdminData } from './use-admin-data'

export function PlansView({
  view,
  canManage,
  onEdit,
  onRetry,
}: {
  view: Load<Plan[]>
  canManage: boolean
  onEdit: (plan: Plan) => void
  onRetry: () => void
}) {
  const t = useTranslations('Admin.plans')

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

  return (
    <div className="space-y-4">
      {view.stale ? <StaleNotice onRetry={onRetry} /> : null}
      {view.data.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-card px-4 py-12 text-center">
          <Coins className="size-12 text-muted-foreground" />
          <h2 className="text-base font-semibold">{t('emptyTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('emptyBody')}</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>{t('fields.name')}</TableHead>
                {[...PLAN_LIMITS, ...PLAN_FLAGS].map((key) => (
                  <TableHead key={key}>{t(`fields.${key}`)}</TableHead>
                ))}
                {canManage ? (
                  <TableHead>
                    <span className="sr-only">{t('edit')}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.data.map((plan) => (
                <TableRow key={plan.id}>
                  <TableCell className="font-semibold">{plan.name}</TableCell>
                  {PLAN_LIMITS.map((key) => (
                    <TableCell key={key}>
                      {plan[key] === UNLIMITED
                        ? t('unlimited')
                        : plan[key].toLocaleString(APP_FORMAT_LOCALE ?? 'en-US')}
                    </TableCell>
                  ))}
                  {PLAN_FLAGS.map((key) => (
                    <TableCell key={key}>{t(plan[key] ? 'yes' : 'no')}</TableCell>
                  ))}
                  {canManage ? (
                    <TableCell className="text-right">
                      {/* The platform's own plan stays unlimited. */}
                      {plan.id === 'internal' ? null : (
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={t('editNamed', { name: plan.name })}
                          onClick={() => onEdit(plan)}
                        >
                          {t('edit')}
                        </Button>
                      )}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

export function Plans({ canManage }: { canManage: boolean }) {
  const t = useTranslations('Admin.plans')
  const { view, load, retry } = useAdminData<{ items: Plan[] }>('/api/admin/plans')
  const [editing, setEditing] = useState<Plan | null>(null)

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} description={t('description')} />
      <PlansView
        view={view.kind === 'ready' ? { ...view, data: view.data.items } : view}
        canManage={canManage}
        onEdit={setEditing}
        onRetry={retry}
      />
      {editing ? (
        <PlanEditDialog
          key={editing.id}
          plan={editing}
          onClose={() => setEditing(null)}
          onChanged={load}
        />
      ) : null}
    </div>
  )
}
