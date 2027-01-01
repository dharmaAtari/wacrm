import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import messages from '@app-messages'
import { usageBody } from '@/lib/account-state/usage.test-helper'

import { UsageView, type UsageLoad } from './usage-panel'

const render = (load: UsageLoad) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <UsageView load={load} onRetry={() => {}} />
    </NextIntlClientProvider>,
  )
const ok = (over: Parameters<typeof usageBody>[0] = {}) =>
  render({ kind: 'ok', usage: usageBody(over) })

const bars = (html: string) => html.match(/role="progressbar"/g)?.length ?? 0

describe('UsageView', () => {
  it('shows it is loading', () => {
    expect(render({ kind: 'loading' })).toContain('Loading usage')
  })

  it('shows a failed load with a way to try again', () => {
    const html = render({ kind: 'error' })

    expect(html).toContain('Try again')
    expect(bars(html)).toBe(0)
  })

  it('shows a bar per limit without a warning below 80%', () => {
    const html = ok({ contacts: { used: 79, limit: 100 } })

    expect(bars(html)).toBe(5)
    expect(html).toContain('79 of 100')
    expect(html).not.toContain('Almost full')
    expect(html).not.toContain('Limit reached')
  })

  it('warns at 80%', () => {
    const html = ok({ contacts: { used: 80, limit: 100 } })

    expect(html).toContain('Almost full')
    expect(html).toContain('bg-status-warning')
  })

  it('says the limit is reached at 100%', () => {
    const html = ok({ contacts: { used: 100, limit: 100 } })

    expect(html).toContain('Limit reached')
    expect(html).toContain('bg-destructive')
  })

  it('shows Unlimited and no bar when there is no limit', () => {
    const html = ok({ contacts: { used: 5000, limit: null } })

    expect(html).toContain('Unlimited')
    expect(bars(html)).toBe(4)
  })

  it('formats storage and says whether API access is included', () => {
    const html = ok({ api_access: false })

    expect(html).toContain('1 MB of 1 GB')
    expect(html).toContain('Not included')
    expect(ok()).toContain('Included')
  })

  it('says when nothing has been used yet', () => {
    const html = ok({
      contacts: { used: 0, limit: 100 },
      active_automations: { used: 0, limit: 25 },
      broadcast_recipients: { used: 0, limit: 500, period: 'lifetime' },
      storage_bytes: { used: 0, limit: 1048576 },
    })

    expect(html).toContain('Nothing used yet')
    expect(ok()).not.toContain('Nothing used yet')
  })
})
