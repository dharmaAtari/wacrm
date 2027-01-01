'use client'

import { useTranslations } from 'next-intl'

import { Building2, CircleAlert, Loader2, Plus } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { statusLabelKey } from '@/lib/admin/organization-form'
import { APP_FORMAT_LOCALE } from '@/lib/i18n/format-locale'

/** One item of `GET /api/admin/organizations`. */
export interface Organization {
  id: string
  name: string
  slug: string
  status: string
  plan_id: string
  owner_email: string | null
  created_at: string
}

// The badge says the status in words; the color only repeats it.
export const STATUS_TONE: Record<string, string> = {
  trial: 'bg-status-good/10 text-status-good',
  active: 'bg-status-good/10 text-status-good',
  past_due: 'bg-status-warning/10 text-status-warning',
  suspended: 'bg-destructive/10 text-destructive',
  cancelled: 'bg-destructive/10 text-destructive',
}

const COLUMNS = ['name', 'slug', 'ownerEmail', 'status', 'plan', 'created'] as const

export function OrganizationsTable({
  items,
  state,
  planNames,
  canCreate,
  filtered,
  onOpen,
  onClearFilters,
  onCreate,
  onRetry,
}: {
  items: Organization[]
  state: 'loading' | 'error' | 'ready'
  planNames: Record<string, string>
  canCreate: boolean
  /** A status or plan filter is on. */
  filtered: boolean
  onOpen: (item: Organization) => void
  onClearFilters: () => void
  onCreate: () => void
  onRetry: () => void
}) {
  const t = useTranslations('Admin.organizations')

  if (state === 'loading' || state === 'error' || items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-card px-4 py-12 text-center">
        {state === 'loading' ? (
          <div role="status" className="flex flex-col items-center gap-2">
            <Loader2 className="size-6 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">{t('loading')}</p>
          </div>
        ) : state === 'error' ? (
          <>
            <CircleAlert className="size-12 text-destructive" />
            <h2 className="text-base font-semibold">{t('loadErrorTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('loadErrorBody')}</p>
            <Button variant="outline" onClick={onRetry}>
              {t('retry')}
            </Button>
          </>
        ) : filtered ? (
          <>
            <Building2 className="size-12 text-muted-foreground" />
            <h2 className="text-base font-semibold">{t('noMatchTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('noMatchBody')}</p>
            <Button variant="outline" onClick={onClearFilters}>
              {t('clearFilters')}
            </Button>
          </>
        ) : (
          <>
            <Building2 className="size-12 text-muted-foreground" />
            <h2 className="text-base font-semibold">{t('emptyTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('emptyBody')}</p>
            {canCreate ? (
              <Button variant="outline" onClick={onCreate}>
                <Plus />
                {t('new')}
              </Button>
            ) : null}
          </>
        )}
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {COLUMNS.map((column) => (
              <TableHead key={column}>{t(`columns.${column}`)}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => (
            <TableRow key={item.id}>
              <TableCell>
                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="rounded-lg text-left font-semibold text-brand-text underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  {item.name}
                </button>
              </TableCell>
              <TableCell>{item.slug}</TableCell>
              <TableCell>{item.owner_email ?? t('noEmail')}</TableCell>
              <TableCell>
                <Badge variant="secondary" className={STATUS_TONE[item.status]}>
                  {t(`status.${statusLabelKey(item.status)}`)}
                </Badge>
              </TableCell>
              <TableCell>{planNames[item.plan_id] ?? item.plan_id}</TableCell>
              <TableCell>
                {new Date(item.created_at).toLocaleDateString(APP_FORMAT_LOCALE ?? 'en-US', {
                  dateStyle: 'medium',
                })}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}
