'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Plus } from '@/components/icons'
import { CommandBar, PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { listQuery, type ListFilters } from '@/lib/admin/organization-actions'
import { STATUSES } from '@/lib/admin/organization-form'
import { createClient } from '@/lib/supabase/client'

import { goToMfa } from './admin-change'

import { CreateOrganizationDialog, type Plan } from './create-organization-dialog'
import { OrganizationDialog } from './organization-dialog'
import { OrganizationsTable, type Organization } from './organizations-table'

interface Page {
  items: Organization[]
  next_cursor: string | null
}

const NO_FILTERS: ListFilters = { status: '', plan: '' }
const ALL = 'all'

async function fetchPage(filters: ListFilters, cursor?: string): Promise<Page> {
  const response = await fetch(`/api/admin/organizations${listQuery(filters, cursor)}`)
  if (response.status === 401) goToMfa()
  if (!response.ok) throw new Error('organizations not loaded')
  return response.json()
}

/** Plans are readable by any signed-in user (row-level security). */
async function fetchPlans(): Promise<Plan[]> {
  const { data, error } = await createClient().from('plans').select('id, name').order('sort_order')
  if (error) throw error
  return data
}

export function Organizations({ canCreate }: { canCreate: boolean }) {
  const t = useTranslations('Admin.organizations')
  const [page, setPage] = useState<Page | null>(null)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreFailed, setMoreFailed] = useState(false)
  const [plans, setPlans] = useState<Plan[]>([])
  const [plansFailed, setPlansFailed] = useState(false)
  const [creating, setCreating] = useState(false)
  const [opened, setOpened] = useState<Organization | null>(null)
  const [filters, setFilters] = useState(NO_FILTERS)
  // Only the answer to the latest question is shown.
  const latest = useRef(0)

  const load = useCallback(() => {
    const asked = ++latest.current
    return fetchPage(filters).then(
      (first) => {
        if (asked !== latest.current) return
        setPage(first)
        setFailed(false)
        setLoadingMore(false)
        setMoreFailed(false)
      },
      () => {
        if (asked === latest.current) setFailed(true)
      },
    )
  }, [filters])

  const loadPlans = useCallback(
    () =>
      fetchPlans().then(
        (found) => {
          setPlans(found)
          setPlansFailed(false)
        },
        () => setPlansFailed(true),
      ),
    [],
  )

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    void loadPlans()
  }, [loadPlans])

  const filter = (next: ListFilters) => {
    setFailed(false)
    setPage(null)
    setFilters(next)
  }

  const loadMore = async (cursor: string) => {
    setLoadingMore(true)
    setMoreFailed(false)
    const asked = latest.current
    try {
      const next = await fetchPage(filters, cursor)
      // The list was read again or filtered meanwhile.
      if (asked !== latest.current) return
      setPage((current) => ({ ...next, items: [...(current?.items ?? []), ...next.items] }))
    } catch {
      if (asked !== latest.current) return
      setMoreFailed(true)
    }
    setLoadingMore(false)
  }

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} description={t('description')} />
      <CommandBar
        filters={
          <>
            <Select
              value={filters.status || ALL}
              onValueChange={(value) =>
                value && filter({ ...filters, status: value === ALL ? '' : value })
              }
            >
              <SelectTrigger aria-label={t('filters.status')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false} align="end">
                <SelectItem value={ALL}>{t('filters.allStatuses')}</SelectItem>
                {STATUSES.map((status) => (
                  <SelectItem key={status} value={status}>
                    {t(`status.${status}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={filters.plan || ALL}
              onValueChange={(value) =>
                value && filter({ ...filters, plan: value === ALL ? '' : value })
              }
            >
              <SelectTrigger aria-label={t('filters.plan')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false} align="end">
                <SelectItem value={ALL}>{t('filters.allPlans')}</SelectItem>
                {plans.map((plan) => (
                  <SelectItem key={plan.id} value={plan.id}>
                    {plan.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        }
      >
        {canCreate ? (
          <Button variant="command" onClick={() => setCreating(true)}>
            <Plus />
            {t('new')}
          </Button>
        ) : null}
      </CommandBar>

      <OrganizationsTable
        items={page?.items ?? []}
        state={failed ? 'error' : page ? 'ready' : 'loading'}
        planNames={Object.fromEntries(plans.map((plan) => [plan.id, plan.name]))}
        canCreate={canCreate}
        filtered={Boolean(filters.status || filters.plan)}
        onOpen={setOpened}
        onClearFilters={() => filter(NO_FILTERS)}
        onCreate={() => setCreating(true)}
        onRetry={() => {
          setFailed(false)
          setPage(null)
          void load()
        }}
      />

      {!failed && page?.next_cursor ? (
        <div className="flex flex-col items-center gap-2">
          {moreFailed ? (
            <p role="alert" className="text-sm text-destructive">
              {t('loadErrorBody')}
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
        <OrganizationDialog
          key={opened.id}
          id={opened.id}
          name={opened.name}
          // The routes check the role again; this only decides what to offer.
          canManage={canCreate}
          plans={plans}
          plansFailed={plansFailed}
          onRetryPlans={loadPlans}
          onClose={() => setOpened(null)}
          onListChanged={load}
        />
      ) : null}

      {creating ? (
        <CreateOrganizationDialog
          plans={plans}
          plansFailed={plansFailed}
          onRetryPlans={loadPlans}
          onClose={() => setCreating(false)}
          onListChanged={load}
        />
      ) : null}
    </div>
  )
}
