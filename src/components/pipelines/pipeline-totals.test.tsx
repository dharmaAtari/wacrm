import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next-intl', async (load) => ({
  ...(await load<typeof import('next-intl')>()),
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ defaultCurrency: 'INR' }) }))

import { formatCurrency } from '@/lib/currency'
import type { Deal, PipelineStage } from '@/types'
import { PipelineAnalytics } from './pipeline-analytics'
import { PipelineBoard } from './pipeline-board'

const stages = [
  { id: 's1', name: 'Won', position: 0, color: '#000000' },
] as PipelineStage[]
const deal = (id: string, currency: string) =>
  ({ id, title: id, value: 1000, currency, stage_id: 's1', status: 'open' }) as Deal
const deals = [deal('a', 'USD'), deal('b', 'INR')]
const inr = formatCurrency(1000, 'INR')
const usd = formatCurrency(1000, 'USD')
const added = formatCurrency(2000, 'INR')

describe('pipeline totals in two currencies', () => {
  it('shows a total per currency on the board column', () => {
    const html = renderToStaticMarkup(
      <PipelineBoard
        stages={stages}
        deals={deals}
        onDealMoved={() => {}}
        onAddDeal={() => {}}
        onEditDeal={() => {}}
      />,
    )
    expect(html).toContain(`${inr} · ${usd}`)
    expect(html).not.toContain(added)
  })

  it('shows pipeline, average and weighted value per currency', () => {
    const html = renderToStaticMarkup(<PipelineAnalytics stages={stages} deals={deals} />)
    // Three metrics, each with one line per currency.
    expect(html.split(`>${inr}<`)).toHaveLength(4)
    expect(html.split(`>${usd}<`)).toHaveLength(4)
    expect(html).not.toContain(added)
  })
})

describe('deal currency', () => {
  const form = readFileSync('src/components/pipelines/deal-form.tsx', 'utf8')

  it('offers no currency picker', () => {
    expect(form).not.toContain('CURRENCIES')
    expect(form).not.toContain('setCurrency')
  })

  it('sends the currency on a new deal only', () => {
    expect(form.split('currency: defaultCurrency')).toHaveLength(2)
    expect(form).toContain('.insert({ ...payload, currency: defaultCurrency,')
  })
})

describe('the automation builder', () => {
  it("sends the browser's time zone when it creates", () => {
    const builder = readFileSync('src/components/automations/automation-builder.tsx', 'utf8')
    expect(builder).toContain('timezone: browserTimeZone(),')
  })
})
