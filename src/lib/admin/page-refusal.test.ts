import { describe, expect, it, vi } from 'vitest'

import { MfaRequiredError, NotFoundError } from '@/lib/auth/platform-admin'

import { refuseAdminPage } from './page-refusal'

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`)
  },
}))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

describe('refuseAdminPage', () => {
  it('answers anyone who is not an admin with not found', () => {
    expect(() => refuseAdminPage(new NotFoundError())).toThrow('NEXT_NOT_FOUND')
  })

  it('sends an admin without a fresh code to the two-factor page', () => {
    expect(() => refuseAdminPage(new MfaRequiredError())).toThrow('NEXT_REDIRECT /admin/mfa')
  })

  it('rethrows anything else, so no page is shown', () => {
    const err = new Error('boom')
    expect(() => refuseAdminPage(err)).toThrow(err)
  })
})
