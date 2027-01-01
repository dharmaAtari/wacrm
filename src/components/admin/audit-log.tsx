'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { History } from '@/components/icons'
import { PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { actionKey, actorKey, type AuditEntry } from '@/lib/admin/platform-views'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'

import { goToMfa } from './admin-change'
import { LoadState } from './data-state'

interface Page {
  items: AuditEntry[]
  next_cursor: string | null
}

const formatTime = (timestamp: string) =>
  new Date(timestamp).toLocaleString(APP_FORMAT_LOCALE ?? 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  })

// The log outlives its organizations, so some have only an id.
const organization = (entry: AuditEntry) => entry.account_name ?? entry.account_id ?? '—'

/** The admin's email, or else who the actor is in words. */
function useWho() {
  const t = useTranslations('Admin.audit.actors')
  return (entry: AuditEntry) => {
    if (entry.admin_email) return entry.admin_email
    const key = actorKey(entry.actor)
    return key ? t(key) : entry.actor
  }
}

function useActionLabel() {
  const t = useTranslations('Admin.audit.actions')
  return (action: string) => {
    const key = actionKey(action)
    return key ? t(key) : action
  }
}

export function AuditTable({
  items,
  state,
  onOpen,
  onRetry,
}: {
  items: AuditEntry[]
  state: 'loading' | 'error' | 'ready'
  onOpen: (entry: AuditEntry) => void
  onRetry: () => void
}) {
  const t = useTranslations('Admin.audit')
  const label = useActionLabel()
  const who = useWho()

  if (state !== 'ready') {
    return (
      <LoadState
        kind={state}
        loading={t('loading')}
        errorTitle={t('loadErrorTitle')}
        onRetry={onRetry}
      />
    )
  }
  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-card px-4 py-12 text-center">
        <History className="size-12 text-muted-foreground" />
        <h2 className="text-base font-semibold">{t('emptyTitle')}</h2>
        <p className="text-sm text-muted-foreground">{t('emptyBody')}</p>
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>{t('columns.time')}</TableHead>
            <TableHead>{t('columns.action')}</TableHead>
            <TableHead>{t('columns.organization')}</TableHead>
            <TableHead>{t('columns.who')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((entry) => (
            <TableRow key={entry.id}>
              <TableCell>{formatTime(entry.created_at)}</TableCell>
              <TableCell>
                <button
                  type="button"
                  onClick={() => onOpen(entry)}
                  className="rounded-lg text-left font-semibold text-brand-text underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  {label(entry.action)}
                </button>
              </TableCell>
              <TableCell>{organization(entry)}</TableCell>
              <TableCell>{who(entry)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

/** The body of the modal of one entry. */
export function AuditDetails({ entry }: { entry: AuditEntry }) {
  const t = useTranslations('Admin.audit')
  const label = useActionLabel()
  const who = useWho()
  const rows = [
    ['time', formatTime(entry.created_at)],
    ['action', label(entry.action)],
    ['organization', organization(entry)],
    ['who', who(entry)],
  ] as const

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <dl className="grid grid-cols-1 gap-x-4 sm:grid-cols-[10rem_1fr] sm:gap-y-1">
        {rows.map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{t(`columns.${key}`)}</dt>
            <dd className="mb-2 break-words sm:mb-0">{value}</dd>
          </div>
        ))}
      </dl>
      <section className="flex flex-col gap-2">
        <h3 className="text-base font-semibold">{t('recorded')}</h3>
        <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs break-words whitespace-pre-wrap">
          {JSON.stringify(entry.details, null, 2)}
        </pre>
      </section>
    </div>
  )
}

async function fetchPage(cursor?: string): Promise<Page> {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : ''
  const response = await fetch(`/api/admin/audit${query}`)
  if (response.status === 401) goToMfa()
  if (!response.ok) throw new Error('activity not loaded')
  return response.json()
}

export function AuditLog() {
  const t = useTranslations('Admin.audit')
  const tCommon = useTranslations('Admin.common')
  const [page, setPage] = useState<Page | null>(null)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreFailed, setMoreFailed] = useState(false)
  const [opened, setOpened] = useState<AuditEntry | null>(null)

  const load = useCallback(
    () =>
      fetchPage().then(
        (first) => {
          setPage(first)
          setFailed(false)
        },
        () => setFailed(true),
      ),
    [],
  )

  useEffect(() => {
    void load()
  }, [load])

  const loadMore = async (cursor: string) => {
    setLoadingMore(true)
    setMoreFailed(false)
    try {
      const next = await fetchPage(cursor)
      setPage((current) => ({ ...next, items: [...(current?.items ?? []), ...next.items] }))
    } catch {
      setMoreFailed(true)
    }
    setLoadingMore(false)
  }

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} description={t('description')} />
      <AuditTable
        items={page?.items ?? []}
        state={page ? 'ready' : failed ? 'error' : 'loading'}
        onOpen={setOpened}
        onRetry={() => {
          setFailed(false)
          void load()
        }}
      />

      {page?.next_cursor ? (
        <div className="flex flex-col items-center gap-2">
          {moreFailed ? (
            <p role="alert" className="text-sm text-destructive">
              {tCommon('loadErrorBody')}
            </p>
          ) : null}
          <Button
            variant="outline"
            disabled={loadingMore}
            onClick={() => page.next_cursor && loadMore(page.next_cursor)}
          >
            {loadingMore ? t('loading') : t('loadMore')}
          </Button>
        </div>
      ) : null}

      {opened ? (
        <Dialog open onOpenChange={(open) => !open && setOpened(null)}>
          <DialogContent className="sm:max-w-[800px]">
            <DialogHeader>
              <DialogTitle>{t('detailTitle')}</DialogTitle>
            </DialogHeader>
            <AuditDetails entry={opened} />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}
