'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  settingsChanges,
  settingsValues,
  type PlatformSettings,
  type SettingsValues,
} from '@/lib/admin/platform-views'

import { SaveDialog } from './save-dialog'

type TextKey = Exclude<keyof SettingsValues, 'gst_registered' | 'new_orgs_paused'>
type FlagKey = 'gst_registered' | 'new_orgs_paused'

export function SettingsEditDialog({
  settings,
  onClose,
  onChanged,
}: {
  settings: PlatformSettings
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations('Admin.settings')
  const [values, setValues] = useState(() => settingsValues(settings))
  const set = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) =>
    setValues((current) => ({ ...current, [key]: value }))

  return (
    <SaveDialog
      title={t('edit')}
      url="/api/admin/settings"
      changes={() => settingsChanges(settings, values)}
      onClose={onClose}
      onChanged={onChanged}
    >
      {({ sending, invalid }) => {
        // The server names the field it stores, which for the rate differs.
        const field = (key: TextKey, props: React.ComponentProps<typeof Input> = {}) => (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`settings_${key}`} className="font-semibold">
              {t(`fields.${key}`)}
            </Label>
            <Input
              id={`settings_${key}`}
              autoComplete="off"
              value={values[key]}
              disabled={sending}
              aria-invalid={invalid(key === 'gst_rate' ? 'gst_rate_bp' : key)}
              onChange={(event) =>
                set(
                  key,
                  key === 'seller_gstin' ? event.target.value.toUpperCase() : event.target.value,
                )
              }
              {...props}
            />
          </div>
        )
        const toggle = (key: FlagKey, label: string) => (
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`settings_${key}`} className="font-semibold">
              {label}
            </Label>
            <Switch
              id={`settings_${key}`}
              checked={values[key]}
              disabled={sending}
              onCheckedChange={(checked) => set(key, checked)}
            />
          </div>
        )

        return (
          <>
            {field('seller_name', { maxLength: 200 })}
            <div className="flex flex-col gap-1">
              <Label htmlFor="settings_seller_address" className="font-semibold">
                {t('fields.seller_address')}
              </Label>
              <Textarea
                id="settings_seller_address"
                maxLength={500}
                value={values.seller_address}
                disabled={sending}
                aria-invalid={invalid('seller_address')}
                onChange={(event) => set('seller_address', event.target.value)}
              />
            </div>
            {field('seller_state_code', { maxLength: 2, inputMode: 'numeric' })}
            {field('support_email', { type: 'email', maxLength: 254 })}
            {toggle('gst_registered', t('fields.gst_registered'))}
            <div className="flex flex-col gap-1">
              {field('seller_gstin', { maxLength: 15 })}
              <p className="text-xs text-muted-foreground">{t('gstinHint')}</p>
            </div>
            {field('gst_rate', { inputMode: 'decimal' })}
            {field('sac_code', { maxLength: 20 })}
            {field('invoice_prefix', { maxLength: 10 })}
            <div className="flex flex-col gap-1">
              {toggle('new_orgs_paused', t('pauseSwitch'))}
              <p className="text-xs text-muted-foreground">{t('pauseHint')}</p>
            </div>
          </>
        )
      }}
    </SaveDialog>
  )
}
