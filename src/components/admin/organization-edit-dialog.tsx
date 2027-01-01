'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Loader2 } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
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
import {
  dateInputValue,
  editChanges,
  type ChangeError,
  type EditValues,
  type OrganizationDetail,
} from '@/lib/admin/organization-actions'

import type { Plan } from './create-organization-dialog'
import { ErrorAlert } from './error-alert'

/** Mounted while open, so every opening starts from the stored values. */
export function OrganizationEditDialog({
  detail,
  plans,
  plansFailed,
  onRetryPlans,
  sending,
  failure,
  onSave,
  onClose,
}: {
  detail: OrganizationDetail
  plans: Plan[]
  plansFailed: boolean
  onRetryPlans: () => void
  sending: boolean
  failure: ChangeError | null
  onSave: (changes: Record<string, string>) => void
  onClose: () => void
}) {
  const t = useTranslations('Admin.organizations')
  const { account, plan } = detail
  const [values, setValues] = useState<EditValues>({
    name: account.name,
    slug: account.slug,
    plan_id: account.plan_id,
    trial_ends: dateInputValue(account.trial_ends_at),
  })
  // The organization's own plan can be chosen even while the list is missing.
  const choices = plans.some((known) => known.id === plan.id) ? plans : [plan, ...plans]

  const field = (
    key: keyof EditValues,
    label: string,
    invalid: string,
    props: React.ComponentProps<typeof Input>,
  ) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`edit_${key}`} className="font-semibold">
        {label}
      </Label>
      <Input
        id={`edit_${key}`}
        autoComplete="off"
        value={values[key]}
        onChange={(event) =>
          setValues((current) => ({
            ...current,
            [key]: key === 'slug' ? event.target.value.toLowerCase() : event.target.value,
          }))
        }
        aria-invalid={failure?.fields.includes(invalid) || undefined}
        {...props}
      />
    </div>
  )

  return (
    // Not closable while sending: the answer would be lost.
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('edit.title')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!sending) onSave(editChanges(account, values))
          }}
        >
          {failure ? <ErrorAlert error={failure.key} /> : null}
          {field('name', t('fields.name'), 'name', { required: true, maxLength: 100 })}
          <div className="flex flex-col gap-1">
            {field('slug', t('fields.slug'), 'slug', { required: true, maxLength: 40 })}
            <p className="text-xs text-muted-foreground">{t('slugHint')}</p>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="edit_plan" className="font-semibold">
              {t('fields.plan')}
            </Label>
            <Select
              value={values.plan_id}
              onValueChange={(value) =>
                value && setValues((current) => ({ ...current, plan_id: value }))
              }
            >
              <SelectTrigger
                id="edit_plan"
                className="w-full"
                aria-invalid={failure?.fields.includes('plan_id') || undefined}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {choices.map((choice) => (
                  <SelectItem key={choice.id} value={choice.id}>
                    {choice.name}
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
          <div className="flex flex-col gap-1">
            {field('trial_ends', t('edit.trialEnds'), 'trial_ends_at', { type: 'date' })}
            <p className="text-xs text-muted-foreground">{t('edit.trialHint')}</p>
          </div>
          {/* Primary first, on the left of the row and on top on a phone. */}
          <DialogFooter className="flex-col">
            <Button type="submit" disabled={sending}>
              {sending ? <Loader2 className="animate-spin" /> : null}
              {sending ? t('edit.saving') : t('edit.save')}
            </Button>
            <Button type="button" variant="outline" onClick={onClose} disabled={sending}>
              {t('cancel')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
