import { describe, expect, it } from 'vitest'

import {
  availableActions,
  changeOutcome,
  dateInputValue,
  editChanges,
  listQuery,
  statusBody,
} from './organization-actions'

describe('listQuery', () => {
  it('is empty without a cursor or filter', () => {
    expect(listQuery({ status: '', plan: '' })).toBe('')
  })

  it('carries the cursor and both filters', () => {
    expect(listQuery({ status: 'past_due', plan: 'pro plus' }, 'abc')).toBe(
      '?cursor=abc&status=past_due&plan=pro+plus',
    )
  })
})

describe('availableActions', () => {
  const owner = { canManage: true, ownerSignedIn: true }
  const actions = (status: string, more: Partial<typeof owner> = {}) =>
    availableActions({ ...owner, ...more, status })

  it('offers nothing to support', () => {
    for (const status of ['trial', 'suspended', 'created']) {
      expect(actions(status, { canManage: false, ownerSignedIn: false })).toEqual([])
    }
  })

  it('never offers Suspend on a suspended organization', () => {
    expect(actions('suspended')).toEqual(['edit', 'reactivate', 'restartTrial', 'cancel'])
  })

  it('offers what the status allows', () => {
    expect(actions('created')).toEqual(['edit', 'suspend'])
    expect(actions('pending')).toEqual(['edit', 'suspend'])
    expect(actions('trial')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('active')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('past_due')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('cancelled')).toEqual(['edit', 'reactivate', 'suspend'])
  })

  it('offers resend only until the owner first signs in, and not while pending', () => {
    expect(actions('created', { ownerSignedIn: false })).toContain('resend')
    expect(actions('created', { ownerSignedIn: true })).not.toContain('resend')
    expect(actions('pending', { ownerSignedIn: false })).not.toContain('resend')
  })
})

describe('statusBody', () => {
  it('needs a reason for suspend and cancel', () => {
    expect(statusBody('suspend', '')).toBeNull()
    expect(statusBody('cancel', '')).toBeNull()
    expect(statusBody('suspend', 'policy')).toEqual({ to: 'suspended', reason: 'policy' })
    expect(statusBody('cancel', 'requested')).toEqual({ to: 'cancelled', reason: 'requested' })
  })

  it('sends no reason to reactivate or restart a trial', () => {
    expect(statusBody('reactivate', '')).toEqual({ to: 'active' })
    expect(statusBody('restartTrial', '')).toEqual({ to: 'trial' })
  })
})

describe('editChanges', () => {
  const account = {
    name: 'Acme',
    slug: 'acme',
    plan_id: 'trial',
    trial_ends_at: '2027-01-10T08:00:00.000Z',
  }
  const same = {
    name: 'Acme',
    slug: 'acme',
    plan_id: 'trial',
    trial_ends: dateInputValue(account.trial_ends_at),
  }

  it('sends nothing when nothing changed, so an old trial date is not sent back', () => {
    expect(editChanges(account, same)).toEqual({})
  })

  it('sends only the changed fields', () => {
    expect(editChanges(account, { ...same, name: ' Acme Ltd ' })).toEqual({ name: 'Acme Ltd' })
  })

  it('sends a new trial date as the end of that day', () => {
    const { trial_ends_at } = editChanges(account, { ...same, trial_ends: '2027-02-01' })
    expect(trial_ends_at).toBe(new Date(2027, 1, 1, 23, 59, 59).toISOString())
  })

  it('leaves the trial date alone when the field is empty', () => {
    expect(editChanges(account, { ...same, trial_ends: '' })).toEqual({})
    expect(dateInputValue(null)).toBe('')
  })
})

describe('changeOutcome', () => {
  const error = (key: string, fields: string[] = []) => ({ kind: 'error', key, fields })

  it('is done on success', () => {
    expect(changeOutcome('edit', 200, { ok: true })).toEqual({ kind: 'done' })
  })

  it('sends an out of date code to two-factor', () => {
    expect(changeOutcome('suspend', 401, { code: 'mfa_required' })).toEqual({ kind: 'mfa' })
  })

  it('names the resend limit on a 429 for resend only', () => {
    expect(changeOutcome('resend', 429, {})).toEqual(error('resendLimit'))
    expect(changeOutcome('suspend', 429, {})).toEqual(error('rateLimited'))
  })

  it('maps each refusal', () => {
    const cases: [number, string, string][] = [
      [409, 'slug_taken', 'slugTaken'],
      [422, 'slug_reserved', 'slugReserved'],
      [409, 'invalid_transition', 'invalidTransition'],
      [409, 'account_belongs_to_platform_admin', 'platformAdmin'],
      [409, 'owner_already_active', 'ownerAlreadyActive'],
      [409, 'not_provisioned', 'notProvisioned'],
      [502, 'email_failed', 'resendFailed'],
      [403, 'forbidden', 'forbidden'],
      [404, 'not_found', 'notFound'],
      [500, 'whatever', 'unknown'],
    ]
    for (const [status, code, key] of cases) {
      expect(changeOutcome('edit', status, { code })).toEqual(error(key))
    }
  })

  it('names a refused trial date', () => {
    expect(changeOutcome('edit', 422, { code: 'invalid', fields: ['trial_ends_at'] })).toEqual(
      error('trialEnd', ['trial_ends_at']),
    )
    expect(changeOutcome('edit', 422, { code: 'invalid', fields: ['name'] })).toEqual(
      error('invalid', ['name']),
    )
  })
})
