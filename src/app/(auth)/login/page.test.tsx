import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import messages from '@app-messages'

import LoginPage from './page'

let query = ''
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(query) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

const render = (search: string) => {
  query = search
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <LoginPage />
    </NextIntlClientProvider>,
  )
}

describe('LoginPage after an emailed link failed', () => {
  it('offers a new link when the link expired', () => {
    const html = render('error=link_expired')
    expect(html).toContain('Send me a new link')
    expect(html).toMatch(/<a [^>]*href="\/forgot-password"[^>]*>Send me a new link<\/a>/)
  })

  it('does not offer it for a link that is invalid', () => {
    const html = render('error=link_invalid')
    expect(html).toContain('That link couldn')
    expect(html).not.toContain('Send me a new link')
  })
})
