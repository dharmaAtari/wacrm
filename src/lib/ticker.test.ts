import { spawn, spawnSync } from 'node:child_process'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { plainHttpWarning, startTicker } from '../../scripts/ticker.mjs'

const SECRET = 'ticker-test-secret'
const PATHS = ['/api/automations/cron', '/api/flows/cron']

let server: Server | undefined
let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  server?.closeAllConnections()
  server?.close()
})

type Hit = { url: string; headers: IncomingHttpHeaders }

async function listen(answer: (url: string) => { status: number; location?: string } | null) {
  const hits: Hit[] = []
  server = createServer((request, response) => {
    hits.push({ url: request.url!, headers: request.headers })
    const reply = answer(request.url!)
    if (!reply) return // never answers
    response.writeHead(reply.status, reply.location ? { location: reply.location } : {})
    response.end()
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { baseUrl, hits }
}

const run = (env: Record<string, string>) =>
  spawnSync(process.execPath, ['scripts/ticker.mjs'], {
    env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 20_000,
  })

describe('ticker start', () => {
  it('exits non-zero without the secret', () => {
    const result = run({})
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('AUTOMATION_CRON_SECRET')
  })

  it.each(['not a url', 'ftp://user:pass@host', 'http://user:pass@host'])(
    'exits non-zero for the base URL %s without printing it',
    (url) => {
      const result = run({ AUTOMATION_CRON_SECRET: SECRET, CRON_BASE_URL: url })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('CRON_BASE_URL')
      expect(result.stdout + result.stderr).not.toContain(url)
      expect(result.stdout + result.stderr).not.toContain(SECRET)
    },
  )
})

describe('ticker base URL', () => {
  it.each(['http://app:3000/crm', 'https://crm.example.com/api/'])(
    'refuses %s, which has a path',
    (url) => {
      const result = run({ AUTOMATION_CRON_SECRET: SECRET, CRON_BASE_URL: url })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('CRON_BASE_URL')
      expect(result.stdout + result.stderr).not.toContain(url)
    },
  )

  it.each([
    'http://app:3000',
    'http://localhost:3000/',
    'http://127.0.0.1:3000',
    'https://crm.example.com',
  ])('does not warn for %s', (url) => {
    expect(plainHttpWarning(new URL(url))).toBeNull()
  })

  it('warns at start for plain http to another host, and keeps running', async () => {
    const url = 'http://127.0.0.2:1'
    const child = spawn(process.execPath, ['scripts/ticker.mjs'], {
      env: {
        PATH: process.env.PATH ?? '',
        AUTOMATION_CRON_SECRET: SECRET,
        CRON_BASE_URL: url,
      } as unknown as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stderr.on('data', (chunk) => (output += chunk))
    try {
      await vi.waitFor(() => expect(output).toContain('plain http'), { timeout: 15_000 })
      expect(child.exitCode).toBeNull()
      expect(output).not.toContain(SECRET)
    } finally {
      child.kill()
    }
  }, 20_000)
})

describe('ticker calls', () => {
  const start = (baseUrl: string, options: Record<string, unknown> = {}) => {
    const log = vi.fn()
    stop = startTicker({ baseUrl, secret: SECRET, intervalMs: 20, log, ...options })
    return log
  }
  const count = (hits: Hit[], path: string) => hits.filter((h) => h.url === path).length

  it('calls both routes with the header they check', async () => {
    const { baseUrl, hits } = await listen(() => ({ status: 200 }))
    const log = start(baseUrl)
    await vi.waitFor(() => PATHS.forEach((p) => expect(count(hits, p)).toBeGreaterThan(0)))
    for (const hit of hits) expect(hit.headers['x-cron-secret']).toBe(SECRET)
    expect(log).not.toHaveBeenCalled()
  })

  it('logs a failed call without the secret and goes on', async () => {
    const { baseUrl, hits } = await listen(() => ({ status: 500 }))
    const log = start(baseUrl)
    await vi.waitFor(() => PATHS.forEach((p) => expect(count(hits, p)).toBeGreaterThan(2)))
    expect(log).toHaveBeenCalledWith('/api/flows/cron failed: 500')
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET)
  })

  it('does not follow a redirect with the secret', async () => {
    const { baseUrl, hits } = await listen(() => ({ status: 307, location: '/elsewhere' }))
    const log = start(baseUrl)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('/api/flows/cron failed: 307'))
    expect(count(hits, '/elsewhere')).toBe(0)
  })

  it('does not start a second call while one is running, then times it out', async () => {
    const { baseUrl, hits } = await listen(() => null)
    const log = start(baseUrl, { timeoutMs: 300 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(hits).toHaveLength(2)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('/api/flows/cron failed: TimeoutError'))
  })

  it('never logs the text of a thrown error, which can quote the secret', async () => {
    const log = vi.fn()
    stop = startTicker({ baseUrl: 'http://127.0.0.1:1', secret: 'bad\nsecret', intervalMs: 20, log })
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    expect(JSON.stringify(log.mock.calls)).not.toContain('bad')
  })
})
