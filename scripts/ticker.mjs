// Calls the two scheduled-job routes every minute. Nothing else does.
// Runs as the `ticker` service in docker-compose.yml; see docs/docker.md.
// Node built-ins only: the container has no node_modules.

import { pathToFileURL } from 'node:url'

const PATHS = ['/api/automations/cron', '/api/flows/cron']
const DEFAULT_BASE_URL = 'http://app:3000'

/**
 * Each route has its own loop, so a slow one does not hold up the other
 * and neither is called again before its last call has ended.
 * Returns a function that stops the loops.
 */
export function startTicker({
  baseUrl,
  secret,
  intervalMs = 60_000,
  timeoutMs = 300_000,
  log = console.error,
}) {
  const timers = new Map()
  let stopped = false

  const tick = async (path) => {
    const started = Date.now()
    try {
      const response = await fetch(new URL(path, baseUrl), {
        headers: { 'x-cron-secret': secret },
        // A redirect would carry the secret to wherever it points.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      await response.body?.cancel()
      if (!response.ok) log(`${path} failed: ${response.status}`)
    } catch (error) {
      // The name only: the message of a bad header quotes the secret.
      log(`${path} failed: ${error.name}`)
    }
    if (stopped) return
    const wait = Math.max(0, intervalMs - (Date.now() - started))
    timers.set(path, setTimeout(tick, wait, path))
  }

  for (const path of PATHS) tick(path)

  return () => {
    stopped = true
    for (const timer of timers.values()) clearTimeout(timer)
  }
}

// Hosts reached without leaving the machine or the Compose network.
const LOCAL_HOSTS = ['app', 'localhost', '127.0.0.1']

export function plainHttpWarning(url) {
  if (url.protocol !== 'http:' || LOCAL_HOSTS.includes(url.hostname)) return null
  return 'warning: CRON_BASE_URL is plain http, so the secret travels unencrypted'
}

function refuse(reason) {
  console.error(`ticker: ${reason}`)
  process.exit(1)
}

function main() {
  const secret = process.env.AUTOMATION_CRON_SECRET
  if (!secret) refuse('AUTOMATION_CRON_SECRET is not set')

  const baseUrl = process.env.CRON_BASE_URL || DEFAULT_BASE_URL
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null
  // The value is not printed: it may hold a password.
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
    refuse('CRON_BASE_URL must be an http or https address without a user name')
  }
  // The route paths are added to the host, so a path here would be lost.
  if (url.pathname !== '/') refuse('CRON_BASE_URL must not have a path')

  const warning = plainHttpWarning(url)
  if (warning) console.error(`ticker: ${warning}`)

  startTicker({ baseUrl, secret })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
