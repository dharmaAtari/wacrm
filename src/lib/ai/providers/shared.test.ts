import { describe, expect, it, vi } from 'vitest'
import { providerHttpError, toNetworkError } from './shared'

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

describe('providerHttpError', () => {
  it.each([
    'custom-secret-value',
    'sk-proj-abcdefghijklmnop1234',
  ])('does not repeat the key %s', async (key) => {
    const res = Response.json(
      { error: { message: `Incorrect API key provided: ${key}` } },
      { status: 401 }
    )

    const error = await providerHttpError('OpenAI', res, 'custom-secret-value')

    expect(error.message).toContain('Incorrect API key provided')
    expect(error.message).not.toContain(key)
    expect(error.agentMessage).not.toContain('Incorrect')
  })

  it.each([
    ['an object', { text: 'quoted prompt' }],
    ['a number', 42],
    ['a list', ['quoted prompt']],
  ])('ignores a provider error message that is %s', async (_, message) => {
    const res = Response.json({ error: { message } }, { status: 500 })

    const error = await providerHttpError('OpenAI', res, 'custom-secret-value')

    expect(error.message).toBe(error.agentMessage)
  })
})
