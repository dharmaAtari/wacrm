'use client'

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Loader2 } from '@/components/icons'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { REASONS, type ChangeErrorKey } from '@/lib/admin/organization-actions'

import { ErrorAlert } from './error-alert'

/** The reason, and the button that really does it. */
export function StatusForm({
  action,
  sending,
  failure,
  onConfirm,
  cancel,
}: {
  action: 'suspend' | 'cancel'
  sending: boolean
  failure: ChangeErrorKey | null
  onConfirm: (reason: string) => void
  /** The button that closes the modal. */
  cancel: ReactNode
}) {
  const t = useTranslations('Admin.organizations')
  const [reason, setReason] = useState('')

  return (
    <>
      {failure ? <ErrorAlert error={failure} /> : null}
      <div className="flex flex-col gap-1">
        <Label htmlFor="status_reason" className="font-semibold">
          {t('detail.reason')}
        </Label>
        <Select value={reason || null} onValueChange={(value) => setReason(value ?? '')}>
          <SelectTrigger id="status_reason" className="w-full" disabled={sending}>
            <SelectValue placeholder={t('confirm.chooseReason')} />
          </SelectTrigger>
          <SelectContent>
            {REASONS[action].map((value) => (
              <SelectItem key={value} value={value}>
                {t(`detail.reasons.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {reason === 'policy' ? (
          <p className="text-xs text-muted-foreground">{t('confirm.policyHint')}</p>
        ) : null}
      </div>
      {/* Primary first, on the left of the row and on top on a phone. */}
      <AlertDialogFooter className="flex-col">
        <Button
          variant="destructive"
          disabled={!reason || sending}
          onClick={() => onConfirm(reason)}
        >
          {sending ? <Loader2 className="animate-spin" /> : null}
          {t(`confirm.${action}.submit`)}
        </Button>
        {cancel}
      </AlertDialogFooter>
    </>
  )
}

/** Names the organization before it is suspended or cancelled. */
export function OrganizationStatusDialog({
  action,
  name,
  sending,
  failure,
  onConfirm,
  onClose,
}: {
  action: 'suspend' | 'cancel'
  name: string
  sending: boolean
  failure: ChangeErrorKey | null
  onConfirm: (reason: string) => void
  onClose: () => void
}) {
  const t = useTranslations('Admin.organizations.confirm')

  return (
    // Not closable while sending: the answer would be lost.
    <AlertDialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="text-xl font-semibold break-words">
            {t(`${action}.title`, { name })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t(`${action}.body`)}</AlertDialogDescription>
        </AlertDialogHeader>
        <StatusForm
          action={action}
          sending={sending}
          failure={failure}
          onConfirm={onConfirm}
          cancel={<AlertDialogCancel disabled={sending}>{t('keep')}</AlertDialogCancel>}
        />
      </AlertDialogContent>
    </AlertDialog>
  )
}
