import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import messages from '@app-messages'

import { CreateResult } from './create-organization-dialog'
import { MfaView } from './mfa-setup'
import { OrganizationDetailsView } from './organization-dialog'
import { StatusForm } from './organization-status-dialog'
import { OrganizationsTable } from './organizations-table'

const render = (view: ReactElement) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {view}
    </NextIntlClientProvider>,
  )

const none = () => {}
const row = {
  id: '1',
  name: '<img src=x onerror=alert(1)>',
  slug: 'acme',
  status: 'past_due',
  plan_id: 'trial',
  owner_email: 'owner@example.com',
  created_at: '2026-11-01T10:00:00.000Z',
}
const table = (props: Partial<Parameters<typeof OrganizationsTable>[0]>) =>
  render(
    <OrganizationsTable
      items={[]}
      state="ready"
      planNames={{ trial: 'Trial' }}
      canCreate
      filtered={false}
      onOpen={none}
      onClearFilters={none}
      onCreate={none}
      onRetry={none}
      {...props}
    />,
  )

describe('OrganizationsTable', () => {
  it('shows it is loading', () => {
    expect(table({ state: 'loading' })).toContain('Loading organizations')
  })

  it('shows a failed load with a way to try again, not an empty list', () => {
    const html = table({ state: 'error' })
    expect(html).toContain('Try again')
    expect(html).not.toContain('No organizations yet')
  })

  it('offers creating from the empty state only to an owner', () => {
    expect(table({})).toContain('New organization')
    expect(table({ canCreate: false })).not.toContain('New organization')
  })

  it('shows customer text as text, with the status in words', () => {
    const html = table({ items: [row] })
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img')
    expect(html).toContain('Payment due')
    expect(html).toContain('Trial')
    expect(html).toContain('owner@example.com')
    expect(html).toContain('Nov 1, 2026')
  })
})

describe('OrganizationsTable with details', () => {
  it('makes the name a button that opens the details', () => {
    expect(table({ items: [{ ...row, name: 'Acme' }] })).toMatch(/<button[^>]*>Acme<\/button>/)
  })

  it('says a filter matched nothing, not that there are no organizations', () => {
    const html = table({ filtered: true })
    expect(html).toContain('No matching organizations')
    expect(html).toContain('Clear filters')
    expect(html).not.toContain('No organizations yet')
  })
})

const detail = {
  account: {
    id: '1',
    name: 'Acme',
    slug: 'acme',
    status: 'trial',
    plan_id: 'trial',
    trial_days: 14,
    trial_ends_at: '2026-11-15T10:00:00.000Z',
    current_period_end: null,
    grace_ends_at: null,
    suspended_at: null,
    suspended_reason: null,
    cancelled_at: null,
    delete_after: null,
    created_at: row.created_at,
  },
  plan: { id: 'trial', name: 'Trial plan' },
  usage: { users: 3, contacts: 412, automations: 7, whatsapp_connected: true },
  owner: { email: 'login@example.com', last_sign_in_at: null as string | null },
}

const details = (
  props: Partial<Parameters<typeof OrganizationDetailsView>[0]> = {},
  changes: { status?: string; lastSignIn?: string } = {},
) =>
  render(
    <OrganizationDetailsView
      view={{
        kind: 'ready',
        detail: {
          ...detail,
          account: { ...detail.account, status: changes.status ?? 'trial' },
          owner: { ...detail.owner, last_sign_in_at: changes.lastSignIn ?? null },
        },
      }}
      canManage
      busy={null}
      failure={null}
      emailSent={false}
      onAction={none}
      onRetry={none}
      {...props}
    />,
  )

describe('OrganizationDetailsView', () => {
  it('shows the four usage values and the login email', () => {
    const html = details()
    for (const text of ['Users', '>3<', 'Contacts', '>412<', 'Automations', '>7<']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('WhatsApp')
    expect(html).toContain('Connected')
    expect(html).toContain('login@example.com')
    expect(html).toContain('Never signed in')
  })

  it('shows support no action buttons', () => {
    expect(details({ canManage: false })).not.toContain('<button')
  })

  it('offers resend only while the owner has never signed in', () => {
    expect(details()).toContain('Resend setup email')
    expect(details({}, { lastSignIn: row.created_at })).not.toContain('Resend setup email')
  })

  it('offers no Suspend on a suspended organization', () => {
    const html = details({}, { status: 'suspended' })
    expect(html).not.toContain('>Suspend<')
    expect(html).toContain('Reactivate')
    expect(html).toContain('Restart trial')
  })

  it('shows a refusal, and that the email was sent', () => {
    expect(details({ failure: 'resendLimit' })).toContain('3 an hour')
    expect(details({ emailSent: true })).toContain('Setup email sent')
  })

  it('keeps stale details and says so', () => {
    const html = details({ view: { kind: 'ready', detail, stale: true } })
    expect(html).toContain('may be out of date')
    expect(html).toContain('>412<')
    expect(html).toContain('Try again')
  })

  it('offers Activate on a pending organization', () => {
    expect(details({}, { status: 'pending' })).toContain('>Activate<')
  })

  it('shows loading and a failed load', () => {
    expect(details({ view: { kind: 'loading' } })).toContain('Loading organization')
    const failed = details({ view: { kind: 'error' } })
    expect(failed).toContain('Try again')
    expect(failed).not.toContain('Resend setup email')
  })
})

describe('StatusForm', () => {
  const form = (props: Partial<Parameters<typeof StatusForm>[0]> = {}) =>
    render(
      <StatusForm
        action="suspend"
        sending={false}
        failure={null}
        onConfirm={none}
        cancel={null}
        {...props}
      />,
    )

  it('cannot be confirmed before a reason is chosen', () => {
    const html = form()
    expect(html).toContain('Reason')
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Suspend organization<\/button>/)
  })

  it('shows the refusal', () => {
    expect(form({ failure: 'platformAdmin' })).toContain('platform admin&#x27;s organization')
  })
})

describe('CreateResult', () => {
  it('says created', () => {
    expect(render(<CreateResult kind="created" onDone={none} />)).toContain('Organization created')
  })

  it('says the organization exists when only the email failed', () => {
    const html = render(<CreateResult kind="emailFailed" onDone={none} />)
    expect(html).toContain('setup email was not sent')
    expect(html).toContain('Forgot password')
  })
})

describe('MfaView', () => {
  const props = { onRetry: none, onVerify: async () => true, onAdd: none, onCancel: none }
  const factor = { id: 'a', factor_type: 'totp', status: 'verified', created_at: row.created_at }

  it('shows loading and a failed load', () => {
    expect(render(<MfaView {...props} view={{ kind: 'loading' }} />)).toContain('Loading')
    expect(render(<MfaView {...props} view={{ kind: 'error' }} />)).toContain('Try again')
  })

  it('shows the QR code and the secret when enrolling', () => {
    const html = render(
      <MfaView
        {...props}
        view={{ kind: 'enrol', factorId: 'n', qrCode: 'data:image/svg+xml;utf-8,x', secret: 'SEC123', adding: false }}
      />,
    )
    expect(html).toContain('src="data:image/svg+xml;utf-8,x"')
    expect(html).toContain('SEC123')
    expect(html).toContain('one-time-code')
    expect(html).not.toContain('Cancel')
  })

  it('asks which authenticator only when there are two', () => {
    const one = render(<MfaView {...props} view={{ kind: 'code', factors: [factor] }} />)
    expect(one).not.toContain('<select')
    const two = render(
      <MfaView {...props} view={{ kind: 'code', factors: [factor, { ...factor, id: 'b' }] }} />,
    )
    expect(two).toContain('<select')
    expect(two).toContain('Authenticator 2')
  })

  it('offers a second factor and the way into the admin once verified', () => {
    const html = render(<MfaView {...props} view={{ kind: 'verified', factors: [factor] }} />)
    expect(html).toContain('Add a second factor')
    expect(html).toContain('href="/admin"')
  })
})
