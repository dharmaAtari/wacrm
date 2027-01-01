import { describe, expect, it } from 'vitest'

import { NotFoundError } from '@/lib/auth/platform-admin'

import {
  parseOrganizationId,
  parseOrganizationPatch,
  parseStatusChange,
} from './organization-detail'

const NOW = Date.parse('2027-01-01T00:00:00Z')

describe('parseOrganizationId', () => {
  it('writes a UUID one way', () => {
    expect(parseOrganizationId('AAAAAAAA-1111-4111-8111-111111111111')).toBe(
      'aaaaaaaa-1111-4111-8111-111111111111',
    )
  })

  it.each(['', '1', 'aaaaaaaa-1111-4111-8111-11111111111', `x' or '1'='1`])(
    'answers not found for %j',
    (id) => {
      expect(() => parseOrganizationId(id)).toThrow(NotFoundError)
    },
  )
})

describe('parseOrganizationPatch', () => {
  it('takes a trial end from now to 365 days ahead, written as UTC', () => {
    expect(
      parseOrganizationPatch({ trial_ends_at: '2028-01-01T05:30:00+05:30' }, NOW),
    ).toEqual({ trial_ends_at: '2028-01-01T00:00:00.000Z' })
  })

  it.each(['2027-02-30T00:00:00Z', '2027-04-31T12:00:00+05:30', '2027-02-29T00:00:00Z'])(
    'refuses the impossible date %s',
    (trial_ends_at) => {
      expect(() => parseOrganizationPatch({ trial_ends_at }, NOW)).toThrow(
        expect.objectContaining({ status: 422, fields: ['trial_ends_at'] }),
      )
    },
  )

  it.each(['2027-01-01T00:00:00Z', '2028-01-01T00:00:01Z', '2027-13-01T00:00:00Z', '2027-02-01'])(
    'refuses the trial end %s',
    (trial_ends_at) => {
      expect(() => parseOrganizationPatch({ trial_ends_at }, NOW)).toThrow(
        expect.objectContaining({ status: 422, fields: ['trial_ends_at'] }),
      )
    },
  )
})

describe('parseStatusChange', () => {
  it('gives no reason as null', () => {
    expect(parseStatusChange({ to: 'active' })).toEqual({ to: 'active', reason: null })
  })

  it('names the reason when it is the fault', () => {
    expect(() => parseStatusChange({ to: 'suspended' })).toThrow(
      expect.objectContaining({ status: 422, fields: ['reason'] }),
    )
  })
})
