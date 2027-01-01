import { describe, expect, it } from 'vitest'

import { NotFoundError } from '@/lib/auth/platform-admin'

import { parsePlanId, parsePlanPatch, parseSettingsPatch } from './platform'

const refused = (fields?: string[]) =>
  expect.objectContaining({ status: 422, code: 'invalid', ...(fields && { fields }) })

describe('parsePlanId', () => {
  it('takes an id of the shape a plan has', () => {
    expect(parsePlanId('starter')).toBe('starter')
  })

  it.each(['', 'A', 'Starter', 'a-b', `x' or '1'='1`, 'a'.repeat(32)])(
    'answers not found for %j',
    (id) => {
      expect(() => parsePlanId(id)).toThrow(NotFoundError)
    },
  )
})

describe('parsePlanPatch', () => {
  it('takes every field at its bounds', () => {
    const patch = {
      max_users: 1,
      max_contacts: 0,
      max_broadcast_recipients: 2147483647,
      max_active_automations: 0,
      storage_mb: 0,
      api_access: false,
      is_public: true,
    }

    expect(parsePlanPatch(patch)).toEqual(patch)
  })

  it.each([
    ['max_users', 0],
    ['max_contacts', -1],
    ['max_broadcast_recipients', 2147483648],
    ['max_active_automations', 1.5],
    ['storage_mb', '5'],
    ['storage_mb', null],
    ['api_access', 'true'],
    ['is_public', null],
  ])('refuses %s = %j', (key, value) => {
    expect(() => parsePlanPatch({ [key]: value })).toThrow(refused([key]))
  })

  it.each([
    [{}],
    [null],
    [[]],
    [{ price_monthly_paise: 0 }],
    [{ sort_order: 1 }],
    [{ broadcast_quota_period: 'month' }],
    [{ max_users: 2, name: 'x' }],
    [JSON.parse('{"__proto__": 1}')],
    [{ constructor: 1 }],
  ])('refuses the body %j', (body) => {
    expect(() => parsePlanPatch(body)).toThrow(refused())
  })
})

describe('parseSettingsPatch', () => {
  it('takes every field, trimmed', () => {
    expect(
      parseSettingsPatch({
        seller_name: ' Fgito ',
        seller_address: 'Line 1\nLine 2',
        seller_state_code: '27',
        gst_registered: true,
        seller_gstin: '27ABCDE1234F1Z5',
        gst_rate_bp: 0,
        sac_code: '998314',
        invoice_prefix: 'FG-27',
        support_email: 'help@example.com',
        new_orgs_paused: true,
      }),
    ).toEqual({
      seller_name: 'Fgito',
      seller_address: 'Line 1\nLine 2',
      seller_state_code: '27',
      gst_registered: true,
      seller_gstin: '27ABCDE1234F1Z5',
      gst_rate_bp: 0,
      sac_code: '998314',
      invoice_prefix: 'FG-27',
      support_email: 'help@example.com',
      new_orgs_paused: true,
    })
  })

  it('lets a text be emptied and an optional field be cleared', () => {
    const patch = {
      seller_name: '',
      seller_address: '',
      seller_state_code: null,
      seller_gstin: null,
      sac_code: null,
      support_email: null,
    }

    expect(parseSettingsPatch(patch)).toEqual(patch)
  })

  it.each([
    ['seller_name', 'x'.repeat(201)],
    ['seller_name', null],
    ['seller_name', 'a\u0000b'],
    ['seller_address', 'x'.repeat(501)],
    ['seller_address', 7],
    ['seller_state_code', '7'],
    ['seller_state_code', 'MH'],
    ['gst_registered', 'yes'],
    ['seller_gstin', '27ABCDE1234F1Z'],
    ['seller_gstin', '27abcde1234f1z5'],
    ['gst_rate_bp', 10001],
    ['gst_rate_bp', -1],
    ['gst_rate_bp', null],
    ['sac_code', 'x'.repeat(21)],
    ['invoice_prefix', ''],
    ['invoice_prefix', 'ABCDEFGHIJK'],
    ['invoice_prefix', 'F G'],
    ['invoice_prefix', null],
    ['support_email', 'nobody'],
    ['support_email', `${'x'.repeat(250)}@a.test`],
    ['new_orgs_paused', 1],
  ])('refuses %s = %j', (key, value) => {
    expect(() => parseSettingsPatch({ [key]: value })).toThrow(refused([key]))
  })

  it.each([
    [{}],
    ['text'],
    [{ id: true }],
    [{ updated_at: '2027-01-01T00:00:00Z' }],
    [{ seller_name: 'x', features: {} }],
  ])('refuses the body %j', (body) => {
    expect(() => parseSettingsPatch(body)).toThrow(refused())
  })

  it('refuses GST switched on while the GSTIN is cleared', () => {
    expect(() => parseSettingsPatch({ gst_registered: true, seller_gstin: null })).toThrow(
      refused(['seller_gstin']),
    )
  })
})
