import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next-intl', async (load) => ({
  ...(await load<typeof import('next-intl')>()),
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ number: (v: number) => String(v) }),
}))

import { formatCurrency } from '@/lib/currency'
import type { CurrencyAmounts, DashboardOverview } from '@/lib/dashboard/overview'
import { KpiRow } from './kpi-row'
import { PipelineCard } from './pipeline-card'

const inr = formatCurrency(1000, 'INR')
const usd = formatCurrency(500, 'USD')
const added = formatCurrency(1500, 'INR')
const both: CurrencyAmounts = [
  { currency: 'INR', value: 1000 },
  { currency: 'USD', value: 500 },
]

const overview = (amounts: CurrencyAmounts) =>
  ({
    days: 7,
    replyTargetMinutes: 5,
    replies: { medianHuman: null, medianHumanPrevious: null },
    volume: { series: [] },
    kpis: { dealsWon: 2, dealsWonPrevious: 0, dealsWonValue: amounts },
    pipeline: {
      pipelines: [{ id: 'p1', name: 'Sales' }],
      stages: [
        { id: 's1', pipelineId: 'p1', name: 'New', color: '#000000', dealCount: 2, totalValue: amounts },
      ],
      stats: [],
    },
  }) as unknown as DashboardOverview

const kpis = (amounts: CurrencyAmounts) =>
  renderToStaticMarkup(<KpiRow data={overview(amounts)} currency="INR" />)
const pipeline = (amounts: CurrencyAmounts) =>
  renderToStaticMarkup(<PipelineCard data={overview(amounts)} currency="INR" />)

describe('dashboard totals in two currencies', () => {
  it('shows one won total per currency', () => {
    const html = kpis(both)
    expect(html).toContain(`>${inr}<`)
    expect(html).toContain(`>${usd}<`)
    expect(html).not.toContain(added)
  })

  it('shows one stage total and one open total per currency', () => {
    const html = pipeline(both)
    // Once on the stage row, once in the open total.
    expect(html.split(`>${inr}<`)).toHaveLength(3)
    expect(html.split(`>${usd}<`)).toHaveLength(3)
    expect(html).not.toContain(added)
  })

  it('scales each bar against its own currency', () => {
    expect(pipeline(both).split('width:100%')).toHaveLength(3)
  })
})

describe('a stage with no deals beside a stage in another currency', () => {
  const data = overview([{ currency: 'USD', value: 500 }])
  data.pipeline.stages.push({ ...data.pipeline.stages[0], id: 's2', dealCount: 0, totalValue: [] })

  it('adds no zero total in the account currency', () => {
    const html = renderToStaticMarkup(<PipelineCard data={data} currency="INR" />)
    // The empty stage's own row only, not the open total.
    expect(html.split(`>${formatCurrency(0, 'INR')}<`)).toHaveLength(2)
    expect(html.split(`>${usd}<`)).toHaveLength(3)
  })
})

describe('dashboard before migration 086', () => {
  it('shows a plain number in the account currency', () => {
    expect(kpis(1000)).toContain(`>${inr}<`)
    expect(pipeline(1000).split(`>${inr}<`)).toHaveLength(3)
  })
})

describe('dashboard with nothing won', () => {
  it('shows zero in the account currency', () => {
    expect(kpis([])).toContain(`>${formatCurrency(0, 'INR')}<`)
  })
})
