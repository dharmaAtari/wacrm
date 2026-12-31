'use client'

import { useRouter } from 'next/navigation'
import { Briefcase, Radio, UserPlus, Zap } from '@/components/icons'
import { useTranslations } from 'next-intl'

import { CommandBar, PageHeader } from '@/components/layout/page-header'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  OVERVIEW_RANGES,
  minutesBetween,
  needsSetup,
  type DashboardOverview,
  type OverviewRange,
} from '@/lib/dashboard/overview'
import { Skeleton } from './skeleton'
import { useFormatDuration } from './use-format-duration'
import { WhatsAppHealthChip } from './whatsapp-health-chip'

const NEW_ITEMS = [
  { key: 'newContact', href: '/contacts', icon: UserPlus },
  { key: 'newDeal', href: '/pipelines', icon: Briefcase },
  { key: 'newBroadcast', href: '/broadcasts/new', icon: Radio },
  { key: 'newAutomation', href: '/automations/new', icon: Zap },
] as const

function partOfDay(date: Date): 'morning' | 'afternoon' | 'evening' {
  const h = date.getHours()
  if (h < 12) return 'morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}

export function OverviewHeader({
  data,
  now,
  name,
  range,
  onRangeChange,
}: {
  data: DashboardOverview | null
  now: number
  name: string | null
  range: OverviewRange
  onRangeChange: (range: OverviewRange) => void
}) {
  const t = useTranslations('Dashboard.overview.header')
  const router = useRouter()
  const formatDuration = useFormatDuration()
  const firstName = name?.trim().split(/\s+/)[0] || null

  let context: string | null = null
  if (data) {
    const a = data.attention
    if (needsSetup(data.setup)) context = t('contextSetup')
    else if (a.waiting > 0 && a.oldestWaitingSince)
      context = t('contextWaiting', {
        count: a.waiting,
        wait: formatDuration(minutesBetween(a.oldestWaitingSince, now)),
      })
    else context = t('contextClear')
  }

  return (
    <div className="space-y-4">
      {data ? (
        <PageHeader
          title={
            firstName
              ? t(`greeting.${partOfDay(new Date(now))}`, { name: firstName })
              : t(`greetingNoName.${partOfDay(new Date(now))}`)
          }
          description={context}
        />
      ) : (
        <div>
          <Skeleton className="h-8 w-56" />
          <Skeleton className="mt-1 h-4 w-80" />
        </div>
      )}
      <CommandBar
        filters={
          <>
            <WhatsAppHealthChip />
            <Tabs value={String(range)} onValueChange={(v) => onRangeChange(Number(v) as OverviewRange)}>
              <TabsList aria-label={t('rangeLabel')}>
                {OVERVIEW_RANGES.map((r) => (
                  <TabsTrigger key={r} value={String(r)} className="px-2.5 text-xs">
                    {t(`range.${r}`)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </>
        }
      >
        {NEW_ITEMS.map(({ key, href, icon: Icon }) => (
          <Button key={key} variant="command" onClick={() => router.push(href)}>
            <Icon className="size-4" aria-hidden />
            {t(key)}
          </Button>
        ))}
      </CommandBar>
    </div>
  )
}
