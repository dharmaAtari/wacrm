import { describe, expect, it, vi } from 'vitest'

import {
  contactLimitMessage,
  contactSaveFailure,
  fetchAccountUsage,
  remainingBroadcastQuota,
  usageLevel,
} from './usage'
import { usageBody } from './usage.test-helper'

const answer = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

describe('usageLevel', () => {
  it.each([
    [79, 100, 'normal'],
    [80, 100, 'warning'],
    [99, 100, 'warning'],
    [100, 100, 'full'],
    [130, 100, 'full'],
    [0, 0, 'full'],
  ] as const)('%i of %i is %s', (used, limit, level) => {
    expect(usageLevel(used, limit)).toBe(level)
  })
})

describe('fetchAccountUsage', () => {
  it('returns the usage', async () => {
    expect(await fetchAccountUsage(answer(usageBody()))).toEqual(usageBody())
  })

  it.each([
    ['a refused request', answer({ error: 'x' }, 500)],
    ['an unexpected body', answer({})],
    ['a network failure', vi.fn(async () => Promise.reject(new Error('down')))],
  ])('returns null for %s', async (_name, request) => {
    expect(await fetchAccountUsage(request as typeof fetch)).toBeNull()
  })
})

describe('remainingBroadcastQuota', () => {
  it('is what is left, never below zero', () => {
    const left = (used: number, limit: number | null) =>
      remainingBroadcastQuota(
        usageBody({ broadcast_recipients: { used, limit, period: 'month' } }),
      )
    expect(left(90, 100)).toBe(10)
    expect(left(130, 100)).toBe(0)
    expect(left(5, null)).toBeNull()
  })
})

describe('contactLimitMessage', () => {
  const refusal = { message: 'plan_limit_contacts', hint: 'plan_limit_contacts' }

  it('names the limit when the database refuses a contact', async () => {
    expect(await contactLimitMessage(refusal, answer(usageBody()))).toBe(
      "The plan's limit of 100 contacts is reached.",
    )
  })

  it('still says the limit is reached when the number cannot be read', async () => {
    expect(await contactLimitMessage(refusal, answer({}, 500))).toBe(
      "The plan's contact limit is reached.",
    )
  })

  it('is null for any other error', async () => {
    const request = answer(usageBody())

    expect(await contactLimitMessage({ code: '23514', message: 'x' }, request)).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })
})

describe('contactSaveFailure', () => {
  it('names the limit when that is what refused', async () => {
    const refusal = { message: 'plan_limit_contacts' }

    expect(await contactSaveFailure(refusal, 'Failed', answer(usageBody()))).toBe(
      "The plan's limit of 100 contacts is reached.",
    )
  })

  it.each([
    ['a database error object', { code: '23514', message: 'violates check constraint "x"' }],
    ['a thrown error', new Error('relation "contacts" does not exist')],
  ])('gives the translated fallback, never the text of %s', async (_name, error) => {
    expect(await contactSaveFailure(error, 'Failed', answer(usageBody()))).toBe('Failed')
  })
})

describe('fetchAccountUsage over the rate limit', () => {
  it('returns null, which the panel shows as its error state', async () => {
    expect(await fetchAccountUsage(answer({ error: 'slow down' }, 429))).toBeNull()
  })
})
