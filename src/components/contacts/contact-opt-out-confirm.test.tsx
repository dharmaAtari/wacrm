// The confirm wiring. There is no DOM here, so the buttons are collected from a
// static render and pressed by hand, and useState is kept between renders.
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  next: 0,
  press: new Map<string, () => void>(),
  mark: vi.fn<(db: unknown, contactId: string) => Promise<string | null>>(),
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => {
    const i = h.next++
    if (i >= h.slots.length) h.slots.push(initial)
    return [h.slots[i], (value: unknown) => (h.slots[i] = value)]
  },
}))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/lib/contacts/opt-out-mark', () => ({ markContactOptedOut: h.mark }))
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}))
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, variant }: { children?: ReactNode; onClick: () => void; variant: string }) => {
    h.press.set(variant, onClick)
    return <button>{children}</button>
  },
}))
// The real dialog is a portal, which a static render leaves empty.
vi.mock('@/components/ui/alert-dialog', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <>{children}</> : null,
    AlertDialogCancel: Pass,
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
  }
})

import { ContactOptOut } from './contact-opt-out'

const onOptedOut = vi.fn()

function render() {
  h.next = 0
  h.press.clear()
  return renderToStaticMarkup(
    <ContactOptOut contactId="c1" optedOutAt={null} onOptedOut={onOptedOut} />,
  )
}

async function markAndConfirm() {
  render()
  h.press.get('outline')!()
  expect(render()).toContain('confirmBody')
  expect(h.mark).not.toHaveBeenCalled()
  h.press.get('destructive')!()
  await new Promise((resolve) => setTimeout(resolve))
  return render()
}

beforeEach(() => {
  h.slots.length = 0
  h.mark.mockReset()
  onOptedOut.mockReset()
})

describe('ContactOptOut confirm', () => {
  it('writes for that contact and reports the database time once', async () => {
    h.mark.mockResolvedValue('2027-01-02T10:00:00Z')

    const html = await markAndConfirm()

    expect(h.mark).toHaveBeenCalledTimes(1)
    expect(h.mark.mock.calls[0][1]).toBe('c1')
    expect(onOptedOut.mock.calls).toEqual([['2027-01-02T10:00:00Z']])
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('confirmBody')
  })

  it('shows the error and reports nothing when the save fails', async () => {
    h.mark.mockResolvedValue(null)

    const html = await markAndConfirm()

    expect(onOptedOut).not.toHaveBeenCalled()
    expect(html).toContain('role="alert"')
    expect(html).toContain('failed')
    expect(html).not.toContain('badge')
  })
})
