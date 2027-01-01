'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { CheckCircle, CircleAlert, Loader2 } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  availableActions,
  REASONS,
  statusBody,
  type ChangeError,
  type ChangeErrorKey,
  type OrganizationAction,
  type OrganizationDetail,
  type StatusAction,
} from '@/lib/admin/organization-actions'
import { statusLabelKey } from '@/lib/admin/organization-form'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'

import { goToMfa, sendChange } from './admin-change'
import type { Plan } from './create-organization-dialog'
import { ErrorAlert } from './error-alert'
import { OrganizationEditDialog } from './organization-edit-dialog'
import { OrganizationStatusDialog } from './organization-status-dialog'
import { STATUS_TONE } from './organizations-table'

type View =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; detail: OrganizationDetail }

const formatDate = (timestamp: string) =>
  new Date(timestamp).toLocaleDateString(APP_FORMAT_LOCALE ?? 'en-US', { dateStyle: 'medium' })

const KNOWN_REASONS = [...REASONS.suspend, 'trial_ended'] as const

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-base font-semibold">{title}</h3>
      {children}
    </section>
  )
}

function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 sm:grid-cols-[10rem_1fr] sm:gap-y-1">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="mb-2 break-words sm:mb-0">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** The body of the details modal: what is known, and what may be done. */
export function OrganizationDetailsView({
  view,
  canManage,
  busy,
  failure,
  emailSent,
  onAction,
  onRetry,
}: {
  view: View
  canManage: boolean
  /** The action being sent, if any. */
  busy: OrganizationAction | null
  failure: ChangeErrorKey | null
  emailSent: boolean
  onAction: (action: OrganizationAction) => void
  onRetry: () => void
}) {
  const t = useTranslations('Admin.organizations')

  if (view.kind === 'loading') {
    return (
      <div role="status" className="flex flex-col items-center gap-2 py-12">
        <Loader2 className="size-6 animate-spin text-primary" />
        <p className="text-muted-foreground">{t('detail.loading')}</p>
      </div>
    )
  }
  if (view.kind === 'error') {
    return (
      <div className="flex flex-col items-center gap-2 py-12 text-center">
        <CircleAlert className="size-12 text-destructive" />
        <p className="text-base font-semibold">{t('detail.loadErrorTitle')}</p>
        <p className="text-muted-foreground">{t('loadErrorBody')}</p>
        <Button variant="outline" onClick={onRetry}>
          {t('retry')}
        </Button>
      </div>
    )
  }

  const { account, plan, usage, owner } = view.detail
  const reason = KNOWN_REASONS.find((known) => known === account.suspended_reason) ?? 'unknown'
  const dates = (
    [
      ['trialEnds', account.trial_ends_at],
      ['paidUntil', account.current_period_end],
      ['graceEnds', account.grace_ends_at],
      ['suspendedOn', account.suspended_at],
      ['cancelledOn', account.cancelled_at],
      ['deleteAfter', account.delete_after],
    ] as const
  ).flatMap(([key, value]): [string, ReactNode][] =>
    value ? [[t(`detail.${key}`), formatDate(value)]] : [],
  )
  const actions = availableActions({
    canManage,
    status: account.status,
    ownerSignedIn: owner.last_sign_in_at !== null,
  })

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Section title={t('detail.details')}>
        <Rows
          rows={[
            [
              t('columns.status'),
              <Badge key="status" variant="secondary" className={STATUS_TONE[account.status]}>
                {t(`status.${statusLabelKey(account.status)}`)}
              </Badge>,
            ],
            ...(account.suspended_reason
              ? ([[t('detail.reason'), t(`detail.reasons.${reason}`)]] as [string, ReactNode][])
              : []),
            [t('columns.slug'), account.slug],
            [t('columns.plan'), plan.name],
            [t('columns.created'), formatDate(account.created_at)],
            ...dates,
          ]}
        />
      </Section>

      <Section title={t('detail.usage')}>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ['users', usage.users],
              ['contacts', usage.contacts],
              ['automations', usage.automations],
              [
                'whatsapp',
                t(usage.whatsapp_connected ? 'detail.connected' : 'detail.notConnected'),
              ],
            ] as const
          ).map(([key, value]) => (
            <div key={key} className="rounded-lg border border-border p-3">
              <dt className="text-xs text-muted-foreground">{t(`detail.${key}`)}</dt>
              <dd className={key === 'whatsapp' ? 'text-base font-semibold' : 'text-2xl font-semibold'}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title={t('detail.owner')}>
        <Rows
          rows={[
            [t('detail.email'), owner.email ?? t('noEmail')],
            [
              t('detail.lastSignIn'),
              owner.last_sign_in_at
                ? formatDate(owner.last_sign_in_at)
                : t('detail.neverSignedIn'),
            ],
          ]}
        />
      </Section>

      {failure ? <ErrorAlert error={failure} /> : null}
      {emailSent ? (
        <p role="status" className="flex items-center gap-2 text-status-good">
          <CheckCircle className="size-5" />
          {t('detail.emailSent')}
        </p>
      ) : null}

      {actions.length > 0 ? (
        // Primary first; one under the other on a phone.
        <div className="flex flex-col gap-2 pt-2 sm:flex-row sm:flex-wrap sm:justify-end">
          {actions.map((action) => (
            <Button
              key={action}
              variant={
                action === 'edit'
                  ? 'default'
                  : action === 'suspend' || action === 'cancel'
                    ? 'destructive'
                    : 'outline'
              }
              disabled={busy !== null}
              onClick={() => onAction(action)}
            >
              {busy === action ? <Loader2 className="animate-spin" /> : null}
              {t(`detail.actions.${action}`)}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Mounted while open, for one organization. */
export function OrganizationDialog({
  id,
  name,
  canManage,
  plans,
  plansFailed,
  onRetryPlans,
  onClose,
  onListChanged,
}: {
  id: string
  /** As the list had it, for the title while loading. */
  name: string
  canManage: boolean
  plans: Plan[]
  plansFailed: boolean
  onRetryPlans: () => void
  onClose: () => void
  onListChanged: () => void
}) {
  const t = useTranslations('Admin.organizations')
  const [view, setView] = useState<View>({ kind: 'loading' })
  /** The action whose own modal is open. */
  const [open, setOpen] = useState<'edit' | 'suspend' | 'cancel' | null>(null)
  const [busy, setBusy] = useState<OrganizationAction | null>(null)
  const [failure, setFailure] = useState<ChangeError | null>(null)
  const [emailSent, setEmailSent] = useState(false)
  const url = `/api/admin/organizations/${encodeURIComponent(id)}`

  const load = useCallback(
    () =>
      fetch(url)
        .then(async (response) => {
          if (response.status === 401) goToMfa()
          if (!response.ok) throw new Error('organization not loaded')
          setView({ kind: 'ready', detail: await response.json() })
        })
        .catch(() => setView({ kind: 'error' })),
    [url],
  )

  useEffect(() => {
    void load()
  }, [load])

  const send = async (
    action: OrganizationAction,
    path: string,
    method: 'POST' | 'PATCH',
    body: unknown,
  ) => {
    setBusy(action)
    setFailure(null)
    setEmailSent(false)
    const outcome = await sendChange(action, path, method, body)
    // The page is leaving.
    if (outcome.kind === 'mfa') return
    if (outcome.kind === 'done') {
      setOpen(null)
      setEmailSent(action === 'resend')
    } else {
      setFailure(outcome)
    }
    // A refusal can mean this modal is out of date, so both are read again.
    onListChanged()
    await load()
    setBusy(null)
  }

  const sendStatus = (action: StatusAction, reason: string) => {
    const body = statusBody(action, reason)
    if (body) void send(action, `${url}/status`, 'POST', body)
  }

  const show = (next: typeof open) => {
    setFailure(null)
    setEmailSent(false)
    setOpen(next)
  }

  const onAction = (action: OrganizationAction) => {
    if (action === 'resend') void send(action, `${url}/resend-setup`, 'POST', {})
    else if (action === 'reactivate' || action === 'restartTrial') sendStatus(action, '')
    else show(action)
  }

  const detail = view.kind === 'ready' ? view.detail : null

  return (
    // Not closable while sending: the answer would be lost.
    <Dialog open onOpenChange={(next) => !next && busy === null && onClose()}>
      <DialogContent className="sm:max-w-[800px]">
        <DialogHeader>
          <DialogTitle className="break-words">{detail?.account.name ?? name}</DialogTitle>
          <DialogDescription>{t('detail.description')}</DialogDescription>
        </DialogHeader>

        <OrganizationDetailsView
          view={view}
          canManage={canManage}
          busy={busy}
          // A modal on top shows its own refusal.
          failure={open ? null : (failure?.key ?? null)}
          emailSent={emailSent}
          onAction={onAction}
          onRetry={() => {
            setView({ kind: 'loading' })
            void load()
          }}
        />

        {detail && open === 'edit' ? (
          <OrganizationEditDialog
            detail={detail}
            plans={plans}
            plansFailed={plansFailed}
            onRetryPlans={onRetryPlans}
            sending={busy !== null}
            failure={failure}
            onSave={(changes) => {
              if (Object.keys(changes).length === 0) show(null)
              else void send('edit', url, 'PATCH', changes)
            }}
            onClose={() => show(null)}
          />
        ) : null}

        {detail && (open === 'suspend' || open === 'cancel') ? (
          <OrganizationStatusDialog
            action={open}
            name={detail.account.name}
            sending={busy !== null}
            failure={failure?.key ?? null}
            onConfirm={(reason) => sendStatus(open, reason)}
            onClose={() => show(null)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
