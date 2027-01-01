'use client'

import { useTranslations } from 'next-intl'

import { CircleAlert, Loader2 } from '@/components/icons'
import { Button } from '@/components/ui/button'

/** A page's content while it is being read, or when it could not be. */
export function LoadState({
  kind,
  loading,
  errorTitle,
  onRetry,
}: {
  kind: 'loading' | 'error'
  loading: string
  errorTitle: string
  onRetry: () => void
}) {
  const t = useTranslations('Admin.common')

  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-card px-4 py-12 text-center">
      {kind === 'loading' ? (
        <div role="status" className="flex flex-col items-center gap-2">
          <Loader2 className="size-6 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">{loading}</p>
        </div>
      ) : (
        <>
          <CircleAlert className="size-12 text-destructive" />
          <h2 className="text-base font-semibold">{errorTitle}</h2>
          <p className="text-sm text-muted-foreground">{t('loadErrorBody')}</p>
          <Button variant="outline" onClick={onRetry}>
            {t('retry')}
          </Button>
        </>
      )}
    </div>
  )
}

/** Above content that could not be read again. */
export function StaleNotice({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('Admin.common')

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-status-warning/10 px-3 py-2 text-sm text-status-warning"
    >
      <CircleAlert className="size-5" />
      <p className="flex-1">{t('stale')}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t('retry')}
      </Button>
    </div>
  )
}
