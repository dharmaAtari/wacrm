import { describe, expect, it } from 'vitest'

import {
  afterChange,
  availableActions,
  changeOutcome,
  clickStep,
  nextView,
  statusRequest,
  type ChangeError,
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
    // Suspend then Reactivate would land on active and skip the trial.
    expect(actions('pending')).toEqual(['edit', 'activate'])
    expect(actions('trial')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('active')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('past_due')).toEqual(['edit', 'suspend', 'cancel'])
    expect(actions('cancelled')).toEqual(['edit', 'reactivate'])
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

  it('sends no reason to activate, reactivate or restart a trial', () => {
    expect(statusBody('activate', '')).toEqual({ to: 'trial' })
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

const refused: ChangeError = { kind: 'error', key: 'platformAdmin', fields: [] }

describe('clickStep', () => {
  it('only opens a modal for edit, suspend and cancel, sending nothing', () => {
    for (const action of ['edit', 'suspend', 'cancel'] as const) {
      expect(clickStep(action)).toEqual({ open: action })
    }
  })

  it('sends the others at once', () => {
    expect(clickStep('activate')).toEqual({
      send: { action: 'activate', path: '/status', method: 'POST', body: { to: 'trial' } },
    })
    expect(clickStep('reactivate')).toMatchObject({ send: { body: { to: 'active' } } })
    expect(clickStep('restartTrial')).toMatchObject({ send: { body: { to: 'trial' } } })
    expect(clickStep('resend')).toEqual({
      send: { action: 'resend', path: '/resend-setup', method: 'POST', body: {} },
    })
  })
})

describe('statusRequest', () => {
  it('is what a confirm sends, and nothing without a reason', () => {
    expect(statusRequest('suspend', '')).toBeNull()
    expect(statusRequest('suspend', 'policy')).toEqual({
      action: 'suspend',
      path: '/status',
      method: 'POST',
      body: { to: 'suspended', reason: 'policy' },
    })
  })
})

describe('afterChange', () => {
  it('closes the modal when the change was made', () => {
    expect(afterChange('suspend', 'suspend', { kind: 'done' })).toEqual({
      open: null,
      failure: null,
      emailSent: false,
    })
    expect(afterChange(null, 'resend', { kind: 'done' })).toMatchObject({ emailSent: true })
  })

  it('keeps the modal and shows why after a 409 or any other failure', () => {
    expect(afterChange('suspend', 'suspend', refused)).toEqual({
      open: 'suspend',
      failure: refused,
      emailSent: false,
    })
    const offline: ChangeError = { kind: 'error', key: 'network', fields: [] }
    expect(afterChange('edit', 'edit', offline)).toMatchObject({ open: 'edit', failure: offline })
  })
})

describe('nextView', () => {
  const detail = { account: { name: 'Acme' } } as never

  it('shows what was read', () => {
    expect(nextView({ kind: 'loading' }, detail)).toEqual({ kind: 'ready', detail })
  })

  it('shows the error when nothing was ever read', () => {
    expect(nextView({ kind: 'loading' }, null)).toEqual({ kind: 'error' })
  })

  it('keeps the loaded details, marked out of date, when reading again fails', () => {
    expect(nextView({ kind: 'ready', detail }, null)).toEqual({
      kind: 'ready',
      detail,
      stale: true,
    })
  })
})
