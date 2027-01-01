import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { definitelyNotSent } from './send-outcome'

const answer = { error: 'text' }

describe('definitelyNotSent', () => {
  it.each([400, 401, 403, 404, 429, 502])('is true when our server refuses with %i', (status) => {
    expect(definitelyNotSent(status, answer)).toBe(true)
  })

  // 504 is meta_timeout; 500 includes "sent to Meta but not saved".
  it.each([408, 500, 503, 504])('is false for %i', (status) => {
    expect(definitelyNotSent(status, answer)).toBe(false)
  })

  it.each([{}, null, '<html>', { error: 1 }])(
    'is false when the answer is not ours: %j',
    (body) => {
      expect(definitelyNotSent(502, body)).toBe(false)
      expect(definitelyNotSent(400, body)).toBe(false)
    },
  )
})

describe('the inbox media send', () => {
  it('deletes the upload only when the message was definitely not sent', () => {
    const thread = readFileSync('src/components/inbox/message-thread.tsx', 'utf8')
    expect(thread.match(/deleteAccountMedia\(/g)).toHaveLength(1)
    expect(thread).toMatch(/if \(definitelyNotSent\(res\.status, data\)\) \{\s+void deleteAccountMedia\(/)
  })
})
