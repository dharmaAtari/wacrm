import { describe, expect, it, vi } from 'vitest'
import { toNetworkError } from './shared'

describe('toNetworkError', () => {
  it('logs the name and cause code, never a key the error quotes', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const error = toNetworkError(
      new TypeError(
        'Headers.append: "Bearer sk-FAKE\nKEY" is an invalid header value.',
        { cause: { code: 'UND_ERR' } }
      )
    )

    const logged = log.mock.calls.flat().join(' ')
    log.mockRestore()
    expect(logged).toContain('TypeError (UND_ERR)')
    expect(logged).not.toContain('FAKE')
    expect(error.message).not.toContain('FAKE')
  })

  it('does not put the underlying error in the message', () => {
    const error = toNetworkError(new Error('connect ECONNREFUSED 10.1.2.3:443'))

    expect(error.code).toBe('network_error')
    expect(error.message).not.toContain('10.1.2.3')
  })
})
