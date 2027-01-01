import { describe, expect, it } from 'vitest'

import en from '../../messages/en.json'
import es from '../../messages/es.json'
import ko from '../../messages/ko.json'
import pt from '../../messages/pt.json'
import {
  isRetryableRecipient,
  recipientErrorText,
  UNKNOWN_DELIVERY_ERROR,
} from './broadcast-retry'

describe('a recipient of unknown delivery', () => {
  it('is not counted for a retry', () => {
    expect(isRetryableRecipient({ status: 'failed', error_message: 'Template is paused' })).toBe(true)
    expect(isRetryableRecipient({ status: 'failed', error_message: UNKNOWN_DELIVERY_ERROR })).toBe(false)
    expect(isRetryableRecipient({ status: 'sent', error_message: null })).toBe(false)
  })

  it('is shown as a sentence, and other errors as stored', () => {
    const unknown = 'May have been delivered'
    expect(recipientErrorText(UNKNOWN_DELIVERY_ERROR, unknown)).toBe(unknown)
    expect(recipientErrorText('Template is paused', unknown)).toBe('Template is paused')
    expect(recipientErrorText(undefined, unknown)).toBeNull()
  })

  it('has its text in all four languages', () => {
    for (const messages of [en, es, pt, ko]) {
      const detail = messages.Broadcasts.detail as Record<string, unknown>
      expect(detail.deliveryUnknown).toBeTruthy()
    }
  })
})
