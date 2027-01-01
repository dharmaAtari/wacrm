import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import en from '@app-messages'
import es from '../../../../messages/es.json'
import ko from '../../../../messages/ko.json'
import pt from '../../../../messages/pt.json'

import { AccountLine, sessionState } from './account'
import ResetPasswordPage from './page'

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

const render = (node: React.ReactNode, locale = 'en', messages: typeof en = en) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>,
  )

describe('sessionState', () => {
  it('shows the form for the email of the signed-in login', () => {
    expect(sessionState({ email: 'owner@acme.test' })).toEqual({
      status: 'ready',
      email: 'owner@acme.test',
    })
  })

  it('treats no session as a link that did not work', () => {
    expect(sessionState(null)).toEqual({ status: 'expired' })
  })
})

describe('AccountLine', () => {
  it('names the account in every language', () => {
    for (const [locale, messages] of Object.entries({ en, es, ko, pt })) {
      const html = render(<AccountLine email="owner@acme.test" />, locale, messages as typeof en)
      expect(html).toContain('owner@acme.test')
      expect(html).not.toContain('ResetPasswordPage.')
    }
    expect(render(<AccountLine email="owner@acme.test" />)).toContain(
      'You are setting the password for',
    )
  })

  it('says nothing when the login has no email', () => {
    expect(render(<AccountLine email="" />)).toBe('')
  })
})

describe('ResetPasswordPage before the session is read', () => {
  it('shows only that it is checking', () => {
    const html = render(<ResetPasswordPage />)
    expect(html).toContain('Checking your link...')
    expect(html).not.toContain('You are setting the password for')
  })
})
