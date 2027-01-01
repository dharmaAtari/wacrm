import { describe, expect, it } from 'vitest'

import { isReadable, isWritable, writeRefusalCode } from './status'

describe('account status rules', () => {
  it.each([
    ['created', false, true, 'account_pending'],
    ['pending', false, true, 'account_pending'],
    ['trial', true, true, null],
    ['active', true, true, null],
    ['past_due', true, true, null],
    ['suspended', false, true, 'account_suspended'],
    ['cancelled', false, false, 'account_cancelled'],
  ])('%s: writable %s, readable %s, code %s', (status, writable, readable, code) => {
    expect(isWritable(status)).toBe(writable)
    expect(isReadable(status)).toBe(readable)
    expect(writeRefusalCode(status)).toBe(code)
  })

  it.each([['bogus'], [''], ['Active'], ['toString'], [null], [undefined]])(
    'refuses an unknown or missing status (%s)',
    (status) => {
      expect(isWritable(status)).toBe(false)
      expect(isReadable(status)).toBe(false)
      expect(writeRefusalCode(status)).toBe('account_suspended')
    },
  )
})
