import { describe, expect, it } from 'vitest'

import { connectionTestOutcome } from './connection-test'

describe('connectionTestOutcome', () => {
  it.each([true, false])(
    'is not a success when Meta was not asked (stored connected: %s)',
    (connected) => {
      expect(connectionTestOutcome(200, { connected, live_check: false })).toBe('not_checked')
    },
  )

  it('is a success after a live check that connected', () => {
    expect(connectionTestOutcome(200, { connected: true })).toBe('connected')
  })

  it('is a failure when the live check did not connect', () => {
    expect(connectionTestOutcome(200, { connected: false })).toBe('failed')
  })

  it('is told apart when the request was rate limited', () => {
    expect(connectionTestOutcome(429, {})).toBe('rate_limited')
  })
})
