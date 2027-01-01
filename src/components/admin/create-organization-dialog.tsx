'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { AlertTriangle, CheckCircle, Loader2 } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { createOutcome, suggestSlug, type CreateOutcome } from '@/lib/admin/organization-form'

export interface Plan {
  id: string
  name: string
}

type Failure = Extract<CreateOutcome, { kind: 'error' }>

/** What the modal shows once the organization exists. */
export function CreateResult({
  kind,
  onDone,
}: {
  kind: 'created' | 'emailFailed'
  onDone: () => void
}) {
  const t = useTranslations('Admin.organizations.result')
  const Icon = kind === 'created' ? CheckCircle : AlertTriangle

  return (
    <div className="flex flex-col gap-4" role="status">
      <div className="flex gap-3">
        <div
          className={`flex size-12 shrink-0 items-center justify-center rounded-lg ${
            kind === 'created'
              ? 'bg-status-good/10 text-status-good'
              : 'bg-status-warning/10 text-status-warning'
          }`}
        >
          <Icon className="size-6" />
        </div>
        <div>
          <p className="text-base font-semibold">{t(`${kind}.title`)}</p>
          <p className="text-sm text-muted-foreground">{t(`${kind}.body`)}</p>
        </div>
      </div>
      <DialogFooter>
        <Button onClick={onDone}>{t('done')}</Button>
      </DialogFooter>
    </div>
  )
}

const EMPTY = { name: '', slug: '', owner_name: '', owner_email: '', trial_days: '14' }

function CreateForm({
  plans,
  plansFailed,
  onRetryPlans,
  sending,
  failure,
  onSubmit,
  onCancel,
}: {
  plans: Plan[]
  plansFailed: boolean
  onRetryPlans: () => void
  sending: boolean
  failure: Failure | null
  onSubmit: (body: Record<string, unknown>) => void
  onCancel: () => void
}) {
  const t = useTranslations('Admin.organizations')
  const [values, setValues] = useState(EMPTY)
  const [planId, setPlanId] = useState('trial')
  const [slugEdited, setSlugEdited] = useState(false)

  const set = (field: keyof typeof EMPTY, value: string) =>
    setValues((current) => ({ ...current, [field]: value }))

  const field = (
    name: keyof typeof EMPTY,
    label: string,
    props: React.ComponentProps<typeof Input>,
  ) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={name} className="font-semibold">
        {label}
      </Label>
      <Input
        id={name}
        required
        autoComplete="off"
        value={values[name]}
        onChange={(event) => set(name, event.target.value)}
        aria-invalid={failure?.fields.includes(name) || undefined}
        {...props}
      />
    </div>
  )

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (sending) return
        onSubmit({ ...values, plan_id: planId, trial_days: Number(values.trial_days) })
      }}
    >
      {failure ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <AlertTriangle className="mt-px size-5 shrink-0" />
          <p>{t(`errors.${failure.key}`)}</p>
        </div>
      ) : null}

      {field('name', t('fields.name'), {
        maxLength: 100,
        onChange: (event) => {
          const name = event.target.value
          setValues((current) => ({
            ...current,
            name,
            slug: slugEdited ? current.slug : suggestSlug(name),
          }))
        },
      })}
      <div className="flex flex-col gap-1">
        {field('slug', t('fields.slug'), {
          maxLength: 40,
          onChange: (event) => {
            setSlugEdited(true)
            set('slug', event.target.value.toLowerCase())
          },
        })}
        <p className="text-xs text-muted-foreground">{t('slugHint')}</p>
      </div>
      {field('owner_name', t('fields.ownerName'), { maxLength: 100 })}
      {field('owner_email', t('fields.ownerEmail'), { type: 'email', maxLength: 254 })}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="plan_id" className="font-semibold">
            {t('fields.plan')}
          </Label>
          <Select value={planId} onValueChange={(value) => value && setPlanId(value)}>
            <SelectTrigger
              id="plan_id"
              className="w-full"
              disabled={plans.length === 0}
              aria-invalid={failure?.fields.includes('plan_id') || undefined}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {plans.map((plan) => (
                <SelectItem key={plan.id} value={plan.id}>
                  {plan.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {plansFailed ? (
            <p role="alert" className="text-xs text-destructive">
              {t('plansFailed')}{' '}
              <button type="button" onClick={onRetryPlans} className="font-semibold underline">
                {t('retry')}
              </button>
            </p>
          ) : null}
        </div>
        {field('trial_days', t('fields.trialDays'), {
          type: 'number',
          min: 0,
          max: 90,
          step: 1,
        })}
      </div>

      {/* Primary first, on the left of the row and on top on a phone. */}
      <DialogFooter className="flex-col">
        <Button type="submit" disabled={sending}>
          {sending ? <Loader2 className="animate-spin" /> : null}
          {sending ? t('creating') : t('create')}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel} disabled={sending}>
          {t('cancel')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** Mounted while open, so every opening starts empty. */
export function CreateOrganizationDialog({
  plans,
  plansFailed,
  onRetryPlans,
  onClose,
  onListChanged,
}: {
  plans: Plan[]
  plansFailed: boolean
  onRetryPlans: () => void
  onClose: () => void
  /** The organization exists, or may exist. */
  onListChanged: () => void
}) {
  const t = useTranslations('Admin.organizations')
  const [sending, setSending] = useState(false)
  const [outcome, setOutcome] = useState<CreateOutcome | null>(null)

  const submit = async (body: Record<string, unknown>) => {
    setSending(true)
    let next: CreateOutcome
    try {
      const response = await fetch('/api/admin/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      next = createOutcome(response.status, await response.json().catch(() => null))
    } catch {
      next = { kind: 'error', key: 'network', fields: [] }
    }
    if (next.kind === 'mfa') {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- the server decides again on a full load
      window.location.href = '/admin/mfa'
      return
    }
    setOutcome(next)
    setSending(false)
    if (next.kind !== 'error' || next.key === 'network' || next.key === 'unknown') {
      onListChanged()
    }
  }

  const done = outcome?.kind === 'created' || outcome?.kind === 'emailFailed' ? outcome.kind : null

  return (
    // Not closable while sending: the answer would be lost.
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('new')}</DialogTitle>
          <DialogDescription>{t('newDescription')}</DialogDescription>
        </DialogHeader>
        {done ? (
          <CreateResult kind={done} onDone={onClose} />
        ) : (
          <CreateForm
            plans={plans}
            plansFailed={plansFailed}
            onRetryPlans={onRetryPlans}
            sending={sending}
            failure={outcome?.kind === 'error' ? outcome : null}
            onSubmit={submit}
            onCancel={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
