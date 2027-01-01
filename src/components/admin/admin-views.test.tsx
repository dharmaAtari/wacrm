import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import messages from '@app-messages'

import { CreateResult } from './create-organization-dialog'
import { MfaView } from './mfa-setup'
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
