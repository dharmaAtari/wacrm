import { readEnv } from './env'

/** GET on the running app. Redirects are returned, not followed. */
export function appFetch(path: string, cookie?: string): Promise<Response> {
  return fetch(new URL(path, readEnv().appUrl), {
    headers: cookie ? { cookie } : {},
    redirect: 'manual',
  })
}
