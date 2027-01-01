import { describe, expect, it } from 'vitest'

import {
  actionKey,
  nextLoad,
  planChanges,
  planValues,
  saveOutcome,
  settingsChanges,
  settingsValues,
  UNLIMITED,
  type Plan,
  type PlatformSettings,
} from './platform-views'

const plan: Plan = {
  id: 'starter',
  name: 'Starter',
  max_users: 5,
  max_contacts: UNLIMITED,
  max_broadcast_recipients: 1000,
  max_active_automations: 10,
  storage_mb: 500,
  api_access: false,
  is_public: true,
}

const settings: PlatformSettings = {
  seller_name: 'Fgito',
  seller_address: 'Line 1\nLine 2',
  seller_state_code: '27',
  gst_registered: false,
  seller_gstin: null,
  gst_rate_bp: 1800,
  sac_code: null,
  invoice_prefix: 'FG',
  support_email: 'help@example.com',
  new_orgs_paused: false,
}

describe('planChanges', () => {
  it('shows a stored unlimited limit as the Unlimited choice', () => {
    const values = planValues(plan)
    expect(values.unlimited.max_contacts).toBe(true)
    expect(values.max_contacts).toBe('')
    expect(values.unlimited.max_users).toBe(false)
    expect(values.max_users).toBe('5')
  })

  it('sends nothing when nothing changed', () => {
    expect(planChanges(plan, planValues(plan))).toEqual({})
  })

  it('never sends an emptied limit as unlimited', () => {
    const values = { ...planValues(plan), max_users: '', storage_mb: '  ' }
    expect(planChanges(plan, values)).toEqual({ max_users: '', storage_mb: '' })
  })

  it('sends 2147483647 when Unlimited is chosen, whatever the field holds', () => {
    const values = planValues(plan)
    values.unlimited = { ...values.unlimited, max_users: true }
    expect(planChanges(plan, values)).toEqual({ max_users: UNLIMITED })
  })

  it('sends only what changed', () => {
    const values = { ...planValues(plan), api_access: true }
    values.unlimited = { ...values.unlimited, max_contacts: false }
    values.max_contacts = '200'
    expect(planChanges(plan, values)).toEqual({ max_contacts: 200, api_access: true })
  })

  it('leaves what is not a whole number for the server to refuse', () => {
    const values = { ...planValues(plan), max_users: '1e3', storage_mb: '-1' }
    expect(planChanges(plan, values)).toEqual({ max_users: '1e3', storage_mb: '-1' })
  })
})

describe('settingsChanges', () => {
  it('sends nothing when nothing changed, also with Windows line ends', () => {
    const stored = { ...settings, seller_address: 'Line 1\r\nLine 2' }
    expect(settingsChanges(stored, settingsValues(settings))).toEqual({})
  })

  it('sends only the changed fields', () => {
    const values = { ...settingsValues(settings), seller_name: ' Fgito Ltd ', new_orgs_paused: true }
    expect(settingsChanges(settings, values)).toEqual({
      seller_name: 'Fgito Ltd',
      new_orgs_paused: true,
    })
  })

  it('sends emptied optional text as null, never as an empty string', () => {
    const stored = { ...settings, seller_gstin: '27ABCDE1234F1Z5', sac_code: '998314' }
    const values = {
      ...settingsValues(stored),
      seller_state_code: '  ',
      seller_gstin: '',
      sac_code: '',
      support_email: '',
    }
    expect(settingsChanges(stored, values)).toEqual({
      seller_state_code: null,
      seller_gstin: null,
      sac_code: null,
      support_email: null,
    })
  })

  it('does not send an optional field that was and stays empty', () => {
    const values = { ...settingsValues(settings), sac_code: '' }
    expect(settingsChanges(settings, values)).toEqual({})
  })

  it('reads the GST rate as a percentage', () => {
    expect(settingsValues(settings).gst_rate).toBe('18')
    const to = (gst_rate: string) =>
      settingsChanges(settings, { ...settingsValues(settings), gst_rate })
    expect(to('12.5')).toEqual({ gst_rate_bp: 1250 })
    expect(to('18.00')).toEqual({})
    expect(to('')).toEqual({ gst_rate_bp: '' })
    expect(to('abc')).toEqual({ gst_rate_bp: 'abc' })
  })
})

describe('saveOutcome', () => {
  it('is done on success and sends to two-factor when the code is old', () => {
    expect(saveOutcome(200, { ok: true })).toEqual({ kind: 'done' })
    expect(saveOutcome(401, { code: 'mfa_required' })).toEqual({ kind: 'mfa' })
  })

  it('names the refusal and the fields', () => {
    expect(saveOutcome(422, { code: 'invalid', fields: ['seller_gstin', 3] })).toEqual({
      kind: 'error',
      key: 'invalid',
      fields: ['seller_gstin'],
    })
  })

  it.each([
    [422, 'internal_plan', 'internalPlan'],
    [403, 'forbidden', 'forbidden'],
    [404, 'not_found', 'notAllowed'],
    [429, undefined, 'rateLimited'],
    [500, 'toString', 'unknown'],
  ])('%s %s reads as %s', (status, code, key) => {
    expect(saveOutcome(status, { code })).toEqual({ kind: 'error', key, fields: [] })
  })
})

describe('nextLoad', () => {
  it('keeps what was loaded when reading again fails', () => {
    expect(nextLoad({ kind: 'ready', data: 1 }, null)).toEqual({
      kind: 'ready',
      data: 1,
      stale: true,
    })
    expect(nextLoad({ kind: 'loading' }, null)).toEqual({ kind: 'error' })
    expect(nextLoad({ kind: 'ready', data: 1, stale: true }, 2)).toEqual({
      kind: 'ready',
      data: 2,
    })
  })
})

describe('actionKey', () => {
  it('names the actions it knows', () => {
    expect(actionKey('org.resend_setup')).toBe('org_resend_setup')
    expect(actionKey('something.else')).toBeNull()
  })
})
