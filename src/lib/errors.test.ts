import { describe, expect, it } from 'vitest'
import {
  UserFacingError,
  errorForLog,
  hasControlCharacter,
  publicErrorText,
} from './errors'
import { MetaApiError } from './whatsapp/meta-api'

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

  it('keeps the message of an error written for the user', () => {
    expect(errorForLog(new UserFacingError('Name it'))).toBe(
      'UserFacingError: Name it'
    )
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
