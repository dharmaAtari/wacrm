import { afterEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({
  claimPendingExecution: vi.fn(),
  expireAwaitingReplies: vi.fn(),
  requeueStalledExecutions: vi.fn(),
  resumePendingExecution: vi.fn(),
}))

vi.mock('@/lib/automations/engine', () => engine)
vi.mock('@/lib/automations/due-executions', () => ({ loadDueExecutions: vi.fn() }))

import { GET } from './route'

const call = (secret?: string) =>
  GET(
    new Request('http://localhost/api/automations/cron', {
      headers: secret === undefined ? {} : { 'x-cron-secret': secret },
    }),
  )

afterEach(() => vi.unstubAllEnvs())

describe('GET /api/automations/cron refuses', () => {
  const ranNothing = () => {
    for (const fn of Object.values(engine)) expect(fn).not.toHaveBeenCalled()
  }

  it('answers 503 when no secret is configured', async () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', '')
    expect((await call('anything')).status).toBe(503)
    ranNothing()
  })

  it.each([undefined, '', 'cron-secreT', 'cron-secret-longer'])(
    'answers 401 for the secret %s',
    async (secret) => {
      vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret')
      expect((await call(secret)).status).toBe(401)
      ranNothing()
    },
  )
})
