// What the admin routes read off a request before they change anything
// (decision 0004, item 12). Server-only.

import { isIP } from 'node:net'

import { ForbiddenError } from '@/lib/auth/account'
import { getClientIp } from '@/lib/rate-limit'

const USER_AGENT_MAX = 300

/** Who the request came from, for the audit row. */
export interface RequestMeta {
  ip: string | null
  userAgent: string | null
}

export function requestMeta(request: Request): RequestMeta {
  const ip = getClientIp(request)
  return {
    // The column is `inet`, which refuses an IPv6 zone such as `%eth0`.
    ip: isIP(ip) && !ip.includes('%') ? ip : null,
    userAgent: request.headers.get('user-agent')?.slice(0, USER_AGENT_MAX) || null,
  }
}

/** The origin the site is served on, or null when it is not configured. */
export function siteOrigin(): string | null {
  try {
    const { origin } = new URL(process.env.NEXT_PUBLIC_SITE_URL?.trim() ?? '')
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

/**
 * Refuses a request another site could have made a signed-in admin send: it
 * must be JSON and carry the site's own `Origin`. Without a configured
 * origin everything is refused.
 */
export function assertSameOriginJson(request: Request): void {
  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const origin = siteOrigin()
  if (type !== 'application/json' || !origin || request.headers.get('origin') !== origin) {
    throw new ForbiddenError()
  }
}
