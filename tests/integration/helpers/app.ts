import { readEnv } from './env'

export interface AppRequest {
  method?: string
  /** An API key, sent as a bearer token. */
  apiKey?: string
  /** Sent as JSON. */
  body?: unknown
  /** The address the app sees the caller at, for its per-address limits. */
  ip?: string
}

/** A request to the running app. Redirects are returned, not followed. */
export function appFetch(
  path: string,
  cookie?: string,
  { method = 'GET', apiKey, body, ip }: AppRequest = {}
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (cookie) headers.cookie = cookie
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (ip) headers['x-real-ip'] = ip

  return fetch(new URL(path, readEnv().appUrl), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
}
