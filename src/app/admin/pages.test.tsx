import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MfaRequiredError, NotFoundError } from '@/lib/auth/platform-admin'

import AdminHome from './page'
import MfaPage from './mfa/page'
import OrganizationsPage from './organizations/page'
import AuditPage from './audit/page'
import PlansPage from './plans/page'
import SettingsPage from './settings/page'

const { requirePlatformAdmin, requirePlatformAdminEnrolment } = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  requirePlatformAdminEnrolment: vi.fn(),
}))

vi.mock('@/lib/auth/platform-admin', async (original) => ({
  ...(await original<typeof import('@/lib/auth/platform-admin')>()),
  requirePlatformAdmin,
  requirePlatformAdminEnrolment,
}))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`)
  },
}))
vi.mock('@/components/admin/mfa-setup', () => ({ MfaSetup: () => null }))
vi.mock('@/components/admin/organizations', () => ({ Organizations: () => null }))
vi.mock('@/components/admin/overview', () => ({ Overview: () => null }))
vi.mock('@/components/admin/plans', () => ({ Plans: () => null }))
vi.mock('@/components/admin/audit-log', () => ({ AuditLog: () => null }))
vi.mock('@/components/admin/settings', () => ({ Settings: () => null }))

const admin = { userId: 'u', email: 'a@example.com', role: 'owner' }

beforeEach(() => {
  requirePlatformAdmin.mockReset().mockResolvedValue(admin)
  requirePlatformAdminEnrolment.mockReset().mockResolvedValue(admin)
})

describe.each([
  ['/admin', AdminHome],
  ['/admin/organizations', OrganizationsPage],
  ['/admin/plans', PlansPage],
  ['/admin/audit', AuditPage],
  ['/admin/settings', SettingsPage],
])('%s', (_path, page) => {
  it('is not found for anyone else', async () => {
    requirePlatformAdmin.mockRejectedValue(new NotFoundError())
    await expect(page()).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('redirects to the two-factor page without a fresh code', async () => {
    requirePlatformAdmin.mockRejectedValue(new MfaRequiredError())
    await expect(page()).rejects.toThrow('NEXT_REDIRECT /admin/mfa')
  })
})

describe('the pages for a verified admin', () => {
  it('shows the overview and the activity log', async () => {
    await expect(AdminHome()).resolves.toBeTruthy()
    await expect(AuditPage()).resolves.toBeTruthy()
  })

  it.each([
    ['owner', true],
    ['support', false],
  ])('offers changing plans and settings to %s: %s', async (role, canManage) => {
    requirePlatformAdmin.mockResolvedValue({ ...admin, role })
    expect((await PlansPage()).props).toEqual({ canManage })
    expect((await SettingsPage()).props).toEqual({ canManage })
  })

  it.each([
    ['owner', true],
    ['support', false],
  ])('offers creating to %s: %s', async (role, canCreate) => {
    requirePlatformAdmin.mockResolvedValue({ ...admin, role })
    expect((await OrganizationsPage()).props).toEqual({ canCreate })
  })
})

describe('/admin/mfa', () => {
  it('is not found for anyone who is not an admin', async () => {
    requirePlatformAdminEnrolment.mockRejectedValue(new NotFoundError())
    await expect(MfaPage()).rejects.toThrow('NEXT_NOT_FOUND')
    expect(requirePlatformAdmin).not.toHaveBeenCalled()
  })

  it('stays, asking for a code, when the code is missing or old', async () => {
    requirePlatformAdmin.mockRejectedValue(new MfaRequiredError())
    expect((await MfaPage()).props).toEqual({ fresh: false })
  })

  it('knows when the code is fresh', async () => {
    expect((await MfaPage()).props).toEqual({ fresh: true })
  })

  it('shows nothing when the second check fails some other way', async () => {
    requirePlatformAdmin.mockRejectedValue(new Error('boom'))
    await expect(MfaPage()).rejects.toThrow('boom')
  })
})
