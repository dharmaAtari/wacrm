import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import messages from '@app-messages'
import type { AccountRole } from '@/lib/auth/roles'

import { ContactOptOut, ContactOptOutView } from './contact-opt-out'

const auth = vi.hoisted(() => ({
  value: { profileLoading: false, accountRole: 'agent' as AccountRole | null },
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth.value }))

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>,
  )

const optOut = (optedOutAt: string | null) =>
  render(<ContactOptOut contactId="c1" optedOutAt={optedOutAt} onOptedOut={() => {}} />)

beforeEach(() => {
  auth.value = { profileLoading: false, accountRole: 'agent' }
})

describe('ContactOptOut', () => {
  it('shows the badge and the date when the contact has opted out', () => {
    const html = optOut('2027-01-02T10:00:00Z')

    expect(html).toContain('Opted out')
    expect(html).toContain('Jan 2, 2027')
    expect(html).toContain('text-status-warning')
  })

  it('offers no button, and so no undo, for an opted-out contact', () => {
    expect(optOut('2027-01-02T10:00:00Z')).not.toContain('<button')
  })

  it.each(['agent', 'admin', 'owner'] as const)('offers the button to an %s', (role) => {
    auth.value = { profileLoading: false, accountRole: role }
    const html = optOut(null)

    expect(html).toContain('Mark as opted out')
    expect(html).not.toContain('text-status-warning')
  })

  it.each([
    ['a viewer', { profileLoading: false, accountRole: 'viewer' as const }],
    ['someone with no role', { profileLoading: false, accountRole: null }],
    ['a profile still loading', { profileLoading: true, accountRole: 'agent' as const }],
  ])('renders nothing for %s', (_name, value) => {
    auth.value = value
    expect(optOut(null)).toBe('')
  })

  it('after a failed save shows the error and no badge', () => {
    const html = render(
      <ContactOptOutView optedOutAt={null} canMark failed saving={false} onMark={() => {}} />,
    )

    expect(html).toContain('role="alert"')
    expect(html).toContain('Could not mark this contact as opted out.')
    expect(html).not.toContain('text-status-warning')
    expect(html).toContain('Mark as opted out')
  })
})
