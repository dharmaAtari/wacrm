import { beforeEach, describe, expect, it, vi } from 'vitest'

import { classifyOptKeyword, isContactOptedOut, setOptOut } from './opt-out'

const h = vi.hoisted(() => ({ rpc: vi.fn(), read: vi.fn(), eq: vi.fn(), from: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({ rpc: h.rpc, from: h.from }),
}))

beforeEach(() => {
  h.rpc.mockReset().mockResolvedValue({ data: true, error: null })
  h.read.mockReset()
  h.eq.mockReset()
  const query = {
    select: () => query,
    eq: (column: string, value: string) => {
      h.eq(column, value)
      return query
    },
    maybeSingle: h.read,
  }
  h.from.mockReset().mockReturnValue(query)
})

describe('classifyOptKeyword', () => {
  it.each([' stop ', 'STOP', 'Unsubscribe', 'Stop   All', 'stop\nall', 'बंद', 'रोको'])(
    'reads %j as stop',
    (text) => {
      expect(classifyOptKeyword(text)).toBe('stop')
    },
  )

  it.each(['start', ' Subscribe '])('reads %j as start', (text) => {
    expect(classifyOptKeyword(text)).toBe('start')
  })

  it.each(['stop it', '', '   ', 'stopp', 'please stop', 'stop.', 'stopall', 'restart'])(
    'reads %j as neither',
    (text) => {
      expect(classifyOptKeyword(text)).toBeNull()
    },
  )
})

describe('setOptOut', () => {
  it('passes the account, contact and proven identities, and returns the change', async () => {
    await expect(
      setOptOut(
        'acc-1',
        'contact-1',
        false,
        'keyword',
        { phone: '919800000001', waUserId: 'IN.abc' },
        new Date('2027-01-02T03:04:05Z'),
      ),
    ).resolves.toBe(true)

    expect(h.rpc).toHaveBeenCalledWith('set_contact_opt_out', {
      p_account_id: 'acc-1',
      p_contact_id: 'contact-1',
      p_opted_out: false,
      p_source: 'keyword',
      p_phone: '919800000001',
      p_user_id: 'IN.abc',
      p_message_at: '2027-01-02T03:04:05.000Z',
    })
  })

  it('sends null for identities that are not proven, and returns false for no change', async () => {
    h.rpc.mockResolvedValue({ data: false, error: null })

    await expect(setOptOut('acc-1', 'contact-1', true, 'manual', {})).resolves.toBe(false)

    expect(h.rpc).toHaveBeenCalledWith(
      'set_contact_opt_out',
      expect.objectContaining({ p_phone: null, p_user_id: null, p_message_at: null }),
    )
  })

  it.each([
    ['a database error', { data: null, error: { code: '22023' } }],
    ['no answer', { data: null, error: null }],
  ])('throws on %s', async (_name, response) => {
    h.rpc.mockResolvedValue(response)

    await expect(setOptOut('acc-1', 'contact-1', false, 'keyword', {})).rejects.toThrow(
      'set_contact_opt_out',
    )
  })

  it.each(['manual', 'api'] as const)('refuses to opt back in by %s', async (source) => {
    await expect(
      setOptOut('acc-1', 'contact-1', false, source, { phone: '919800000001' }),
    ).rejects.toThrow('keyword')

    expect(h.rpc).not.toHaveBeenCalled()
  })
})

describe('isContactOptedOut', () => {
  it('reads the contact of that account only', async () => {
    h.read.mockResolvedValue({ data: { opted_out_at: null }, error: null })

    await expect(isContactOptedOut('acc-1', 'contact-1')).resolves.toBe(false)

    expect(h.from).toHaveBeenCalledWith('contacts')
    expect(h.eq.mock.calls).toEqual([
      ['id', 'contact-1'],
      ['account_id', 'acc-1'],
    ])
  })

  it.each([
    ['the contact has opted out', { data: { opted_out_at: '2027-01-01T00:00:00Z' }, error: null }],
    ['the database errors', { data: null, error: { code: '57014' } }],
    ['there is no such contact', { data: null, error: null }],
  ])('is true when %s', async (_name, response) => {
    h.read.mockResolvedValue(response)

    await expect(isContactOptedOut('acc-1', 'contact-1')).resolves.toBe(true)
  })

  it('is true when the read throws', async () => {
    h.read.mockRejectedValue(new Error('network'))

    await expect(isContactOptedOut('acc-1', 'contact-1')).resolves.toBe(true)
  })
  it('logs the code of a database error and nothing else', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.read.mockResolvedValue({ data: null, error: { code: '57014', message: 'row detail' } })

    await isContactOptedOut('acc-1', 'contact-1')

    expect(log.mock.calls).toEqual([['[opt-out] read failed:', '57014']])
    log.mockRestore()
  })
})
