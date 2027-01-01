'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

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
            <div key={key} className="flex flex-col gap-1">
              <Label htmlFor={`plan_${key}`} className="font-semibold">
                {t(`fields.${key}`)}
              </Label>
              <Input
                id={`plan_${key}`}
                inputMode="numeric"
                autoComplete="off"
                placeholder={t('unlimited')}
                value={values[key]}
                disabled={sending}
                aria-invalid={invalid(key)}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [key]: event.target.value }))
                }
              />
            </div>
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
