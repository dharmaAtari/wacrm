import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import messages from '@app-messages'

import { AdminShell } from './admin-shell'
import { AuditDetails, AuditTable } from './audit-log'
import { OverviewView } from './overview'
import { PlanLimitField } from './plan-edit-dialog'
import { PlansView } from './plans'
import { SettingsView } from './settings'

const { usePathname } = vi.hoisted(() => ({ usePathname: vi.fn() }))

vi.mock('next/navigation', () => ({ usePathname }))
vi.mock('@/components/layout/mode-toggle', () => ({ ModeToggle: () => null }))
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))

const render = (view: ReactElement) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {view}
    </NextIntlClientProvider>,
  )

const none = () => {}

beforeEach(() => {
  usePathname.mockReturnValue('/admin')
})

const links = (html: string) =>
  [...html.matchAll(/<a\b[^>]*>/g)].map(([tag]) => ({
    href: tag.match(/href="([^"]*)"/)?.[1],
    current: tag.includes('aria-current="page"'),
  }))

describe('AdminShell', () => {
  it('has five menu items', () => {
    expect(links(render(<AdminShell>x</AdminShell>)).map((link) => link.href)).toEqual([
      '/admin',
      '/admin/organizations',
      '/admin/plans',
      '/admin/audit',
      '/admin/settings',
    ])
  })

  it.each([
    ['/admin', '/admin'],
    ['/admin/plans', '/admin/plans'],
    ['/admin/settings', '/admin/settings'],
  ])('marks one item active on %s', (path, active) => {
    usePathname.mockReturnValue(path)
    const current = links(render(<AdminShell>x</AdminShell>)).filter((link) => link.current)
    expect(current.map((link) => link.href)).toEqual([active])
  })
})

const states = (view: (state: { kind: 'loading' } | { kind: 'error' }) => ReactElement) => {
  expect(render(view({ kind: 'loading' }))).toContain('role="status"')
  expect(render(view({ kind: 'error' }))).toContain('Try again')
}

const overview = {
  by_status: { created: 0, pending: 1, trial: 12, active: 7, past_due: 1, suspended: 0, cancelled: 0 },
  trials_ending_7d: [{ id: '1', name: 'Acme', trial_ends_at: '2026-11-15T10:00:00.000Z' }],
  past_due: [],
}

describe('OverviewView', () => {
  it('shows a count per status and the two lists', () => {
    const html = render(<OverviewView view={{ kind: 'ready', data: overview }} onRetry={none} />)
    for (const text of ['On trial', '>12<', 'Active', '>7<', 'Acme', 'Nov 15, 2026']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('No payment is due')
  })

  it('has loading and error states, and says when it is stale', () => {
    states((view) => <OverviewView view={view} onRetry={none} />)
    const stale = render(
      <OverviewView view={{ kind: 'ready', data: overview, stale: true }} onRetry={none} />,
    )
    expect(stale).toContain('may be out of date')
    expect(stale).toContain('Acme')
  })
})

const limits = {
  max_users: 5,
  max_contacts: 2147483647,
  max_broadcast_recipients: 100,
  max_active_automations: 3,
  storage_mb: 500,
  api_access: true,
  is_public: false,
}
const plans = [
  { id: 'starter', name: 'Starter', ...limits },
  { id: 'internal', name: 'Internal', ...limits },
]

describe('PlansView', () => {
  const view = (canManage: boolean, data = plans) =>
    render(
      <PlansView view={{ kind: 'ready', data }} canManage={canManage} onEdit={none} onRetry={none} />,
    )

  it('offers Edit on every plan but internal, and reads no limit as Unlimited', () => {
    const html = view(true)
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).toContain('aria-label="Edit Starter"')
    expect(html).not.toContain('Edit Internal')
    expect(html).toContain('Unlimited')
    expect(html).not.toContain('2147483647')
  })

  it('offers support no Edit', () => {
    expect(view(false)).not.toContain('<button')
  })

  it('has loading, empty and error states', () => {
    states((state) => <PlansView view={state} canManage onEdit={none} onRetry={none} />)
    expect(view(true, [])).toContain('No plans')
  })
})

describe('PlanLimitField', () => {
  const field = (unlimited: boolean) =>
    render(
      <PlanLimitField
        limit="max_users"
        value=""
        unlimited={unlimited}
        disabled={false}
        onValue={none}
        onUnlimited={none}
      />,
    )
  const input = (html: string) => html.match(/<input[^>]*id="plan_max_users"[^>]*>/)![0]

  it('offers Unlimited as its own checkbox, which turns the number off', () => {
    expect(field(false)).toContain('role="checkbox"')
    expect(field(false)).toContain('Unlimited')
    expect(input(field(false))).not.toContain(' disabled=""')
    expect(input(field(true))).toContain(' disabled=""')
  })
})

const entry = {
  id: 9,
  created_at: '2026-11-01T10:00:00.000Z',
  actor: 'admin',
  admin_email: 'boss@example.com',
  account_id: 'a1',
  account_name: '<b>Acme</b>',
  action: 'org.update',
  details: { patch: { name: 'Acme' } },
}

describe('AuditTable', () => {
  const table = (props: Partial<Parameters<typeof AuditTable>[0]>) =>
    render(<AuditTable items={[]} state="ready" onOpen={none} onRetry={none} {...props} />)

  it('shows each entry in words, with a button for its details', () => {
    const html = table({ items: [entry] })
    expect(html).toContain('boss@example.com')
    expect(html).toContain('&lt;b&gt;Acme&lt;/b&gt;')
    expect(html).toMatch(/<button[^>]*>Organization changed<\/button>/)
  })

  it('shows an unknown action and a missing name as they are', () => {
    const html = table({
      items: [{ ...entry, action: 'x.y', account_name: null, admin_email: null, actor: 'system' }],
    })
    expect(html).toContain('x.y')
    expect(html).toContain('a1')
    expect(html).toContain('>System<')
  })

  it.each([
    ['system', 'System'],
    ['razorpay', 'Razorpay'],
    ['owner', 'Organization owner'],
    ['admin', 'Platform admin'],
  ])('names the actor %s in words', (actor, words) => {
    const html = table({ items: [{ ...entry, actor, admin_email: null }] })
    expect(html).toContain(`>${words}<`)
    expect(render(<AuditDetails entry={{ ...entry, actor, admin_email: null }} />)).toContain(
      `>${words}<`,
    )
  })

  it('has loading, empty and error states', () => {
    expect(table({ state: 'loading' })).toContain('Loading activity')
    expect(table({ state: 'error' })).toContain('Try again')
    expect(table({})).toContain('No activity yet')
  })

  it('shows the recorded details as text', () => {
    const html = render(<AuditDetails entry={entry} />)
    expect(html).toContain('&quot;patch&quot;')
    expect(html).toContain('Organization changed')
  })
})

const settings = {
  seller_name: 'Fgito',
  seller_address: '',
  seller_state_code: null,
  gst_registered: false,
  seller_gstin: null,
  gst_rate_bp: 1800,
  sac_code: null,
  invoice_prefix: 'FG',
  support_email: 'help@example.com',
  new_orgs_paused: true,
}

describe('SettingsView', () => {
  const view = (canManage: boolean) =>
    render(
      <SettingsView
        view={{ kind: 'ready', data: settings }}
        canManage={canManage}
        onEdit={none}
        onRetry={none}
      />,
    )

  it('reads the settings, with unset ones in words', () => {
    const html = view(true)
    for (const text of ['Fgito', '18%', 'help@example.com', 'Not set', 'Paused']) {
      expect(html).toContain(text)
    }
    expect(html).toMatch(/<button[^>]*>.*Edit settings/)
  })

  it('offers support no Edit', () => {
    expect(view(false)).not.toContain('<button')
  })

  it('has loading and error states', () => {
    states((state) => <SettingsView view={state} canManage onEdit={none} onRetry={none} />)
  })
})
