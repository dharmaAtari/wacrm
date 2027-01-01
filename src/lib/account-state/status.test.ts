import { describe, expect, it } from 'vitest'

import {
  isReadable,
  isWritable,
  STATE_MESSAGE_KEYS,
  writeRefusalCode,
} from './status'
import en from '../../../messages/en.json'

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

describe('STATE_MESSAGE_KEYS', () => {
  it('names a message under LibErrors.auth for every refusal code', () => {
    expect(Object.keys(STATE_MESSAGE_KEYS).sort()).toEqual([
      'account_cancelled',
      'account_pending',
      'account_suspended',
    ])
    for (const key of Object.values(STATE_MESSAGE_KEYS)) {
      expect(en.LibErrors.auth).toHaveProperty(key)
    }
  })
})
