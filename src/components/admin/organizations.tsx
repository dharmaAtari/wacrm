'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Plus } from '@/components/icons'
import { CommandBar, PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'

import { CreateOrganizationDialog, type Plan } from './create-organization-dialog'
import { OrganizationsTable, type Organization } from './organizations-table'

interface Page {
  items: Organization[]
  next_cursor: string | null
}

async function fetchPage(cursor?: string): Promise<Page> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
  const response = await fetch(`/api/admin/organizations${query}`)
  // The code went out of date while the page was open.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- the server decides again on a full load
  if (response.status === 401) window.location.href = '/admin/mfa'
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
    void loadPlans()
  }, [load, loadPlans])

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
      {canCreate ? (
        <CommandBar>
          <Button variant="command" onClick={() => setCreating(true)}>
            <Plus />
            {t('new')}
          </Button>
        </CommandBar>
      ) : null}

      <OrganizationsTable
        items={page?.items ?? []}
        state={failed ? 'error' : page ? 'ready' : 'loading'}
        planNames={Object.fromEntries(plans.map((plan) => [plan.id, plan.name]))}
        canCreate={canCreate}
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
