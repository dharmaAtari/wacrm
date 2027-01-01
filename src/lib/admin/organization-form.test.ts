import { describe, expect, it } from 'vitest'

import en from '@app-messages'

import { createOutcome, statusLabelKey, suggestSlug } from './organization-form'

describe('suggestSlug', () => {
  it.each([
    ['Acme Traders', 'acme-traders'],
    ['  Acme & Sons (India) Pvt. Ltd.  ', 'acme-sons-india-pvt-ltd'],
    ['Café Ñandú', 'cafe-nandu'],
    ['<script>alert(1)</script>', 'script-alert-1-script'],
    ['카페', ''],
    ['', ''],
  ])('turns %j into %j', (name, slug) => {
    expect(suggestSlug(name)).toBe(slug)
  })

  it('is never longer than 40 characters and never ends with a hyphen', () => {
    expect(suggestSlug(`${'a'.repeat(39)} bcd`)).toBe('a'.repeat(39))
    expect(suggestSlug('b'.repeat(60))).toBe('b'.repeat(40))
  })
})

describe('createOutcome', () => {
  it('reads a 201 as created', () => {
    expect(createOutcome(201, { id: 'x' })).toEqual({ kind: 'created' })
  })

  it('reads a failed setup email as created without the email', () => {
    expect(createOutcome(502, { code: 'email_failed' })).toEqual({ kind: 'emailFailed' })
  })

  it('asks for a code again when the code is missing or old', () => {
    expect(createOutcome(401, { code: 'mfa_required' })).toEqual({ kind: 'mfa' })
  })

  it.each([
    [409, 'email_in_use', 'emailInUse'],
    [409, 'slug_taken', 'slugTaken'],
    [422, 'slug_reserved', 'slugReserved'],
    [409, 'new_orgs_paused', 'newOrgsPaused'],
    [403, 'forbidden', 'forbidden'],
    [404, 'not_found', 'notAllowed'],
  ])('maps %i %s to its own message', (status, code, key) => {
    expect(createOutcome(status, { code })).toEqual({ kind: 'error', key, fields: [] })
  })

  it('names the fields a refused body failed on', () => {
    expect(createOutcome(422, { code: 'invalid', fields: ['slug', 'owner_email', 7] })).toEqual({
      kind: 'error',
      key: 'invalid',
      fields: ['slug', 'owner_email'],
    })
  })

  it('reads the rate limit from the status, which has no code', () => {
    expect(createOutcome(429, { error: 'x' })).toMatchObject({ key: 'rateLimited' })
  })

  it.each([
    [500, { error: 'Internal server error' }],
    [502, null],
    [409, { code: 'something_new' }],
    [409, { code: 'toString' }],
    [200, '<html>'],
  ])('never claims success for %i %j', (status, body) => {
    expect(createOutcome(status, body)).toEqual({ kind: 'error', key: 'unknown', fields: [] })
  })

  it('has a message for every key it can return', () => {
    const errors = en.Admin.organizations.errors as Record<string, string>
    for (const key of [
      'invalid', 'emailInUse', 'slugTaken', 'slugReserved', 'newOrgsPaused',
      'forbidden', 'notAllowed', 'rateLimited', 'network', 'unknown',
    ]) {
      expect(errors[key], key).toBeTruthy()
    }
  })
})

describe('statusLabelKey', () => {
  it('has a label for every account status and a fallback', () => {
    const labels = en.Admin.organizations.status as Record<string, string>
    for (const status of [
      'created', 'pending', 'trial', 'active', 'past_due', 'suspended', 'cancelled',
    ]) {
      expect(statusLabelKey(status)).toBe(status)
      expect(labels[status], status).toBeTruthy()
    }
    expect(statusLabelKey('other')).toBe('unknown')
    expect(labels.unknown).toBeTruthy()
  })
})
