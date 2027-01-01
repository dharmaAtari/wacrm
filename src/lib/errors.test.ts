import { describe, expect, it, vi } from 'vitest'
import {
  UserFacingError,
  errorForLog,
  hasControlCharacter,
  publicErrorText,
  redactSecret,
} from './errors'
import { MetaApiError, verifyPhoneNumber } from './whatsapp/meta-api'

const quoting = new TypeError(
  'Headers.append: "Bearer FAKE-TOKEN\nx" is an invalid header value.'
)

describe('publicErrorText', () => {
  it("keeps Meta's message and our own", () => {
    const meta = new MetaApiError('(#100) Invalid parameter', { httpStatus: 400 })

    expect(publicErrorText(meta, 'x')).toBe('(#100) Invalid parameter')
    expect(publicErrorText(new UserFacingError('Name it'), 'x')).toBe('Name it')
  })

  it.each([quoting, new Error('relation secret'), 'boom', null])(
    'answers the fallback for %s',
    (error) => {
      expect(publicErrorText(error, 'Something failed')).toBe('Something failed')
    }
  )
})

describe('errorForLog', () => {
  it('logs only the name and cause code of an unknown error', () => {
    const error = new TypeError('fetch failed FAKE-TOKEN', {
      cause: { code: 'ECONNRESET' },
    })

    expect(errorForLog(error)).toBe('TypeError (ECONNRESET)')
    expect(errorForLog(quoting)).toBe('TypeError')
    expect(errorForLog({ code: '23505', details: 'a row' })).toBe('23505')
    expect(errorForLog('FAKE-TOKEN')).toBe('string')
  })

  it('prints no message, whichever class the error is', () => {
    const meta = new MetaApiError('Hello +15551234567', {
      httpStatus: 400,
      code: 190,
    })

    expect(errorForLog(new UserFacingError('Hello there'))).toBe(
      'UserFacingError'
    )
    expect(errorForLog(meta)).toBe('MetaApiError (190)')
  })
})

describe('hasControlCharacter', () => {
  it.each(['a\nb', 'a\rb', 'a\0b', 'a\tb', 'a\x7fb'])('finds one in %j', (value) => {
    expect(hasControlCharacter(value)).toBe(true)
  })

  it('finds none in an ordinary key', () => {
    expect(hasControlCharacter('sk-proj_ABC.123-xyz')).toBe(false)
  })
})

describe('redactSecret', () => {
  it('takes out the secret given and anything shaped like a Meta token', () => {
    const text = redactSecret(
      'bad custom-secret-value and EAAGm0PX4ZCpsBAKZCabc123 here',
      'custom-secret-value'
    )

    expect(text).toBe('bad [redacted] and [redacted] here')
  })
})

describe('MetaApiError', () => {
  it('never holds a token-shaped string', () => {
    const error = new MetaApiError('token EAAGm0PX4ZCpsBAKZCabc123 is bad', {
      httpStatus: 400,
      details: 'EAAGm0PX4ZCpsBAKZCabc123',
    })

    expect(`${error.message} ${error.details} ${error.stack}`).not.toContain(
      'EAAGm0'
    )
  })

  it("does not repeat the token used when Meta's answer quotes it", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            error: {
              message: 'Malformed access token custom-secret-value',
              error_data: { details: 'custom-secret-value' },
              code: 190,
            },
          },
          { status: 401 }
        )
      )
    )

    const error = await verifyPhoneNumber({
      phoneNumberId: '1',
      accessToken: 'custom-secret-value',
    }).catch((err: MetaApiError) => err)
    vi.unstubAllGlobals()

    expect(error).toBeInstanceOf(MetaApiError)
    expect(JSON.stringify([(error as MetaApiError).message, error])).not.toContain(
      'custom-secret-value'
    )
  })
})
