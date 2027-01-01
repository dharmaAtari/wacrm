'use client'

import { useState, type ReactNode } from 'react'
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
import type { SaveError } from '@/lib/admin/platform-views'

import { sendPlatformChange } from './admin-change'
import { AlertLine } from './error-alert'

/** The modal of a plan or settings form. Mounted while open. */
export function SaveDialog({
  title,
  url,
  changes,
  onClose,
  onChanged,
  children,
}: {
  title: string
  url: string
  /** What the form would send; nothing to send just closes. */
  changes: () => Record<string, unknown>
  onClose: () => void
  /** After any answer: a refusal can mean the page is out of date. */
  onChanged: () => void
  children: (state: { sending: boolean; invalid: (field: string) => true | undefined }) => ReactNode
}) {
  const t = useTranslations('Admin.common')
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<SaveError | null>(null)

  const save = async () => {
    const body = changes()
    if (Object.keys(body).length === 0) return onClose()
    setSending(true)
    setFailure(null)
    const outcome = await sendPlatformChange(url, body)
    // The page is leaving.
    if (outcome.kind === 'mfa') return
    onChanged()
    if (outcome.kind === 'done') return onClose()
    setFailure(outcome)
    setSending(false)
  }

  return (
    // Not closable while sending: the answer would be lost.
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-words">{title}</DialogTitle>
        </DialogHeader>
        <form
          noValidate
          className="flex min-w-0 flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!sending) void save()
          }}
        >
          {failure ? <AlertLine>{t(`errors.${failure.key}`)}</AlertLine> : null}
          {children({
            sending,
            invalid: (field) => failure?.fields.includes(field) || undefined,
          })}
          {/* Primary first, on the left of the row and on top on a phone. */}
          <DialogFooter className="flex-col">
            <Button type="submit" disabled={sending}>
              {sending ? <Loader2 className="animate-spin" /> : null}
              {sending ? t('saving') : t('save')}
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
