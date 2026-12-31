import { describe, expect, it } from 'vitest'
import { toNetworkError } from './shared'

describe('toNetworkError', () => {
  it('does not put the underlying error in the message', () => {
    const error = toNetworkError(new Error('connect ECONNREFUSED 10.1.2.3:443'))

    expect(error.code).toBe('network_error')
    expect(error.message).not.toContain('10.1.2.3')
  })
})
