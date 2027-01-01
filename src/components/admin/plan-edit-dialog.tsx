'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  PLAN_FLAGS,
  PLAN_LIMITS,
  planChanges,
  planValues,
  type Plan,
} from '@/lib/admin/platform-views'

import { SaveDialog } from './save-dialog'

/** A limit: a number, or the deliberate choice of no limit. */
export function PlanLimitField({
  limit,
  value,
  unlimited,
  disabled,
  invalid,
  onValue,
  onUnlimited,
}: {
  limit: (typeof PLAN_LIMITS)[number]
  value: string
  unlimited: boolean
  disabled: boolean
  invalid?: true
  onValue: (value: string) => void
  onUnlimited: (unlimited: boolean) => void
}) {
  const t = useTranslations('Admin.plans')

  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`plan_${limit}`} className="font-semibold">
        {t(`fields.${limit}`)}
      </Label>
      <div className="flex items-center gap-3">
        <Input
          id={`plan_${limit}`}
          inputMode="numeric"
          autoComplete="off"
          value={unlimited ? '' : value}
          disabled={disabled || unlimited}
          aria-invalid={invalid}
          onChange={(event) => onValue(event.target.value)}
        />
        <Label className="shrink-0">
          <Checkbox
            checked={unlimited}
            disabled={disabled}
            aria-label={t('unlimitedNamed', { field: t(`fields.${limit}`) })}
            onCheckedChange={(checked) => onUnlimited(checked)}
          />
          {t('unlimited')}
        </Label>
      </div>
    </div>
  )
}

export function PlanEditDialog({
  plan,
  onClose,
  onChanged,
}: {
  plan: Plan
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations('Admin.plans')
  const [values, setValues] = useState(() => planValues(plan))

  return (
    <SaveDialog
      title={t('editNamed', { name: plan.name })}
      url={`/api/admin/plans/${encodeURIComponent(plan.id)}`}
      changes={() => planChanges(plan, values)}
      onClose={onClose}
      onChanged={onChanged}
    >
      {({ sending, invalid }) => (
        <>
          <p className="text-xs text-muted-foreground">{t('limitHint')}</p>
          {PLAN_LIMITS.map((key) => (
            <PlanLimitField
              key={key}
              limit={key}
              value={values[key]}
              unlimited={values.unlimited[key]}
              disabled={sending}
              invalid={invalid(key)}
              onValue={(value) => setValues((current) => ({ ...current, [key]: value }))}
              onUnlimited={(unlimited) =>
                setValues((current) => ({
                  ...current,
                  unlimited: { ...current.unlimited, [key]: unlimited },
                }))
              }
            />
          ))}
          {PLAN_FLAGS.map((key) => (
            <div key={key} className="flex items-center justify-between gap-3">
              <Label htmlFor={`plan_${key}`} className="font-semibold">
                {t(`fields.${key}`)}
              </Label>
              <Switch
                id={`plan_${key}`}
                checked={values[key]}
                disabled={sending}
                onCheckedChange={(checked) =>
                  setValues((current) => ({ ...current, [key]: checked }))
                }
              />
            </div>
          ))}
        </>
      )}
    </SaveDialog>
  )
}
