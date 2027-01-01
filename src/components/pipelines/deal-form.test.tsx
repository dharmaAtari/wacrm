import { readFileSync } from 'node:fs'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ account: null as { id: string } | null }))

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
// Same as the real hook: the currency reads USD until the account arrives.
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({
    account: h.account,
    accountId: 'acc-1',
    defaultCurrency: h.account ? 'INR' : 'USD',
  }),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
// The real sheet is a portal, which a static render leaves empty.
vi.mock('@/components/ui/sheet', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>
  return { Sheet: Pass, SheetContent: Pass, SheetHeader: Pass, SheetTitle: Pass }
})

import type { Deal } from '@/types'
import { DealForm } from './deal-form'

const render = (deal?: Deal) =>
  renderToStaticMarkup(
    <DealForm
      open
      onOpenChange={() => {}}
      deal={deal}
      pipelineId="p1"
      stages={[]}
      onSaved={() => {}}
    />,
  )

describe('deal form before the account is loaded', () => {
  it('says so on a new deal and shows no fallback currency', () => {
    h.account = null
    const html = render()
    expect(html).toContain('accountNotLoaded')
    expect(html).not.toContain('USD')
  })

  it('does not block an existing deal, which keeps its currency', () => {
    h.account = null
    const html = render({ id: 'd1', currency: 'EUR' } as Deal)
    expect(html).not.toContain('accountNotLoaded')
    expect(html).toContain('EUR')
  })

  it('says nothing once the account is loaded', () => {
    h.account = { id: 'acc-1' }
    const html = render()
    expect(html).not.toContain('accountNotLoaded')
    expect(html).toContain('INR')
  })

  it('refuses the save itself, not only the button', () => {
    const form = readFileSync('src/components/pipelines/deal-form.tsx', 'utf8')
    expect(form).toMatch(/if \(accountMissing\) \{\s+toast\.error\(t\("accountNotLoaded"\)\);\s+return;/)
    expect(form).toContain('disabled={saving || accountMissing ||')
  })
})
