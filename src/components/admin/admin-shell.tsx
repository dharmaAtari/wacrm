'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Building2,
  Coins,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Settings,
  X,
} from '@/components/icons'
import { ModeToggle } from '@/components/layout/mode-toggle'
import { createClient } from '@/lib/supabase/client'
import { cn } from '@/lib/utils'

const TOPBAR_BUTTON =
  'flex h-8 items-center justify-center gap-2 rounded-md px-2 text-sm font-semibold transition-colors hover:bg-white/15'

const NAV = [
  { href: '/admin', key: 'overview', icon: LayoutDashboard },
  { href: '/admin/organizations', key: 'organizations', icon: Building2 },
  { href: '/admin/plans', key: 'plans', icon: Coins },
  { href: '/admin/audit', key: 'audit', icon: History },
  { href: '/admin/settings', key: 'settings', icon: Settings },
] as const

/** Top bar and one-level menu for /admin. It shows no business's data. */
export function AdminShell({ children }: { children: React.ReactNode }) {
  const t = useTranslations('Admin.shell')
  const pathname = usePathname()
  const [open, setOpen] = useState(false)

  const signOut = async () => {
    await createClient().auth.signOut()
    // A full load, so nothing of this session stays in memory.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload
    window.location.href = '/login'
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 bg-topbar px-2 text-topbar-foreground lg:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-label={t('openMenu')}
            className={cn(TOPBAR_BUTTON, 'w-8 lg:hidden')}
          >
            <Menu className="size-5" />
          </button>
          <MessageSquare className="hidden size-6 shrink-0 sm:block" />
          <span className="hidden truncate text-base font-semibold sm:block">Fgito WACRM</span>
          <span className="rounded-md bg-white/15 px-2 text-xs leading-5 font-semibold whitespace-nowrap">
            {t('label')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <ModeToggle className="text-topbar-foreground hover:bg-white/15 hover:text-topbar-foreground" />
          <button type="button" onClick={signOut} className={TOPBAR_BUTTON}>
            <LogOut className="size-5" />
            <span className="sr-only sm:not-sr-only">{t('signOut')}</span>
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {open ? (
          <button
            type="button"
            aria-label={t('closeMenu')}
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-30 bg-scrim lg:hidden"
          />
        ) : null}
        <aside
          aria-label={t('navigation')}
          className={cn(
            'fixed inset-y-0 left-0 z-40 w-64 flex-col border-r border-border bg-card p-2',
            'lg:static lg:z-0 lg:flex lg:w-[220px]',
            open ? 'flex' : 'hidden',
          )}
        >
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={t('closeMenu')}
            className="mb-2 flex size-8 items-center justify-center self-end rounded-md text-muted-foreground hover:bg-accent lg:hidden"
          >
            <X className="size-5" />
          </button>
          <nav className="flex flex-col gap-1">
            {NAV.map(({ href, key, icon: Icon }) => {
              // Every admin address starts with /admin, so the overview is exact.
              const active = href === '/admin' ? pathname === href : pathname.startsWith(href)
              return (
                <Link
                  key={href}
                  href={href}
                  onClick={() => setOpen(false)}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'relative flex h-9 items-center gap-2 rounded-lg px-3 text-sm',
                    active
                      ? 'bg-sidebar-accent font-semibold text-foreground before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-sm before:bg-brand-text'
                      : 'text-sidebar-foreground hover:bg-accent',
                  )}
                >
                  <Icon className={cn('size-5', active && 'text-brand-text')} />
                  {t(key)}
                </Link>
              )
            })}
          </nav>
        </aside>
        <main className="min-w-0 flex-1 overflow-y-auto p-4 sm:px-6">{children}</main>
      </div>
    </div>
  )
}
