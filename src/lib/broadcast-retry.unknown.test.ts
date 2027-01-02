import { describe, expect, it } from 'vitest'

import en from '../../messages/en.json'
import es from '../../messages/es.json'
import ko from '../../messages/ko.json'
import pt from '../../messages/pt.json'
import {
  isRetryableRecipient,
  OPTED_OUT_ERROR,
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
    expect(recipientErrorText(UNKNOWN_DELIVERY_ERROR, unknown, 'Opted out')).toBe(unknown)
    expect(recipientErrorText('Template is paused', unknown, 'Opted out')).toBe('Template is paused')
    expect(recipientErrorText(undefined, unknown, 'Opted out')).toBeNull()
  })

  it('has its text in all four languages', () => {
    for (const messages of [en, es, pt, ko]) {
      const detail = messages.Broadcasts.detail as Record<string, unknown>
      expect(detail.deliveryUnknown).toBeTruthy()
    }
  })
})

describe('a recipient who has opted out', () => {
  it('is not counted for a retry, and is shown as a sentence', () => {
    expect(OPTED_OUT_ERROR).toBe('contact_opted_out')
    expect(isRetryableRecipient({ status: 'failed', error_message: OPTED_OUT_ERROR })).toBe(false)
    expect(recipientErrorText(OPTED_OUT_ERROR, 'Unknown', 'Opted out')).toBe('Opted out')
  })

  it('has its texts in all four languages', () => {
    for (const messages of [en, es, pt, ko]) {
      const detail = messages.Broadcasts.detail as Record<string, unknown>
      const send = messages.LibErrors.send as Record<string, unknown>
      expect(detail.contactOptedOut).toBeTruthy()
      expect(send.allRecipientsOptedOut).toBeTruthy()
    }
  })
})
