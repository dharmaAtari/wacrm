'use client'

import { useCallback, useEffect, useState } from 'react'

import { nextLoad, type Load } from '@/lib/admin/platform-views'

import { goToMfa } from './admin-change'

/** One `GET` under /api/admin. What was loaded stays when reading again fails. */
export function useAdminData<T>(url: string) {
  const [view, setView] = useState<Load<T>>({ kind: 'loading' })

  const load = useCallback(
    () =>
      fetch(url)
        .then(async (response) => {
          if (response.status === 401) goToMfa()
          if (!response.ok) throw new Error('not loaded')
          const data: T = await response.json()
          setView((current) => nextLoad(current, data))
        })
        .catch(() => setView((current) => nextLoad(current, null))),
    [url],
  )

  useEffect(() => {
    void load()
  }, [load])

  const retry = () => {
    // Stale data stays on screen while it is read again.
    if (view.kind === 'error') setView({ kind: 'loading' })
    void load()
  }

  return { view, load, retry }
}
