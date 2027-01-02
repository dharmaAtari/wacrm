import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MetaUnknownDeliveryError, UserFacingError } from '@/lib/errors'

import {
  SendRefusedError,
  withSendPermit,
  type SendContext,
  type Sender,
} from './gate'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  loadPlanLimit: vi.fn(),
  meta: {
    sendTextMessage: vi.fn(),
    sendTemplateMessage: vi.fn(),
    sendMediaMessage: vi.fn(),
    sendInteractiveButtons: vi.fn(),
    sendInteractiveList: vi.fn(),
    sendReactionMessage: vi.fn(),
  },
}))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/whatsapp/meta-api', () => h.meta)
vi.mock('@/lib/account-state/limits', async (original) => ({
  ...(await original<typeof import('@/lib/account-state/limits')>()),
  loadPlanLimit: h.loadPlanLimit,
}))

const PERIOD = '2027-01-01'

const ctx = (over: Partial<SendContext> = {}): SendContext => ({
  accountId: 'acc-1',
  contactId: 'contact-1',
  phone: '919800000001',
  kind: 'template',
  templateCategory: 'Marketing',
  source: 'inbox',
  ...over,
})

const answer = (result: string, status = 'active', period: string | null = null) =>
  h.rpc.mockImplementation(async (name: string) =>
    name === 'authorize_send'
      ? { data: { result, status, period }, error: null }
      : { data: null, error: null },
  )

const releases = () => h.rpc.mock.calls.filter(([name]) => name === 'release_quota')

const templateArgs = { accountId: 'acc-1', to: '919800000001', templateName: 'promo' } as never

/** Meta as it behaves when it takes the request and then says no. */
const rejectAfterRequest = (error: Error) =>
  h.meta.sendTemplateMessage.mockImplementation(async ({ onRequest }) => {
    onRequest()
    throw error
  })

const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('did not throw')
    },
    (error: unknown) => error,
  )

beforeEach(() => {
  h.rpc.mockReset()
  answer('ok', 'active', PERIOD)
  for (const fn of Object.values(h.meta)) fn.mockReset().mockResolvedValue({ messageId: 'wamid.1' })
  h.loadPlanLimit
    .mockReset()
    .mockResolvedValue({ code: 'plan_limit_broadcast_recipients', limit: 100, used: 100 })
})

describe('withSendPermit', () => {
  it('asks with the exact address and runs the work once on ok', async () => {
    answer('ok')
    const work = vi.fn(async () => 'done')

    await expect(withSendPermit(ctx(), work)).resolves.toBe('done')

    expect(work).toHaveBeenCalledTimes(1)
    expect(h.rpc.mock.calls).toEqual([
      [
        'authorize_send',
        {
          p_account_id: 'acc-1',
          p_contact_id: 'contact-1',
          p_phone: '919800000001',
          p_kind: 'template',
          p_category: 'Marketing',
          p_source: 'inbox',
          p_prepaid: false,
        },
      ],
    ])
  })

  it.each([
    ['account_not_writable', 'pending', 'account_pending', 403, 'Your organization is waiting for activation.'],
    ['account_not_writable', 'suspended', 'account_suspended', 403, 'Your organization is suspended.'],
    ['account_not_writable', 'cancelled', 'account_cancelled', 403, 'Your organization is cancelled.'],
    ['account_not_writable', 'active', 'account_suspended', 403, 'Your organization is suspended.'],
    ['contact_opted_out', 'active', 'contact_opted_out', 409, 'This contact has opted out of messages'],
    [
      'plan_limit_broadcast_recipients',
      'active',
      'plan_limit_broadcast_recipients',
      402,
      "This send does not fit in the plan's limit of 100 broadcast recipients.",
    ],
    ['contact_not_found', 'active', 'contact_not_found', 404, 'contact not found for this account'],
  ])('refuses %s (%s) as %s without running the work', async (result, status, code, http, message) => {
    answer(result, status)
    const work = vi.fn()

    const error = await caught(withSendPermit(ctx(), work))

    expect(error).toBeInstanceOf(SendRefusedError)
    expect(error).toBeInstanceOf(UserFacingError)
    expect(error).toMatchObject({ code, status: http, message })
    expect(work).not.toHaveBeenCalled()
    expect(releases()).toEqual([])
  })

  it.each([
    ['a database error', { data: null, error: { code: '22023', message: 'secret detail' } }],
    ['an unknown result', { data: { result: 'maybe', status: 'active', period: null }, error: null }],
    ['no answer', { data: null, error: null }],
  ])('throws a plain error on %s and sends nothing', async (_name, response) => {
    h.rpc.mockResolvedValue(response)
    const work = vi.fn()

    const error = await caught(withSendPermit(ctx(), work))

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(UserFacingError)
    expect((error as Error).message).not.toContain('secret detail')
    expect(work).not.toHaveBeenCalled()
  })

  const METHODS = [
    ['text', 'session', 'sendTextMessage'],
    ['media', 'session', 'sendMediaMessage'],
    ['buttons', 'session', 'sendInteractiveButtons'],
    ['list', 'session', 'sendInteractiveList'],
    ['template', 'template', 'sendTemplateMessage'],
    ['reaction', 'reaction', 'sendReactionMessage'],
  ] as const

  it.each(METHODS)('sender.%s sends for a %s permit', async (method, kind, metaName) => {
    const args = { accountId: 'acc-1', to: '919800000001' } as never

    await expect(
      withSendPermit(ctx({ kind }), (sender) => sender[method](args)),
    ).resolves.toEqual({ messageId: 'wamid.1' })

    expect(h.meta[metaName]).toHaveBeenCalledTimes(1)
    expect(h.meta[metaName].mock.calls[0][0]).toMatchObject({ to: '919800000001' })
  })

  it.each(
    METHODS.flatMap(([method, fits, metaName]) =>
      (['session', 'template', 'reaction'] as const)
        .filter((kind) => kind !== fits)
        .map((kind) => [method, kind, metaName] as const),
    ),
  )('sender.%s refuses a %s permit without calling Meta', async (method, kind, metaName) => {
    await expect(
      withSendPermit(ctx({ kind }), (sender) => sender[method]({} as never)),
    ).rejects.toThrow('does not fit')

    expect(h.meta[metaName]).not.toHaveBeenCalled()
  })

  it('gives the unit back once when the work fails before the request', async () => {
    const failure = new Error('could not build')
    h.meta.sendTemplateMessage.mockRejectedValue(failure)

    const error = await caught(
      withSendPermit(ctx(), async (sender) => {
        await sender.template(templateArgs).catch(() => {})
        return sender.template(templateArgs)
      }),
    )

    expect(error).toBe(failure)
    expect(releases()).toEqual([
      ['release_quota', { p_account_id: 'acc-1', p_period_start: PERIOD, p_n: 1 }],
    ])
  })

  it('keeps the unit when the request was handed to Meta, and calls the caller onRequest', async () => {
    const failure = new Error('Meta said no')
    rejectAfterRequest(failure)
    const onRequest = vi.fn()

    const error = await caught(
      withSendPermit(ctx(), (sender) =>
        sender.template({ ...(templateArgs as object), onRequest } as never),
      ),
    )

    expect(error).toBe(failure)
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(releases()).toEqual([])
  })

  it('keeps the unit after an unknown delivery and passes the error through', async () => {
    const failure = new MetaUnknownDeliveryError('unknown')

    const error = await caught(
      withSendPermit(ctx(), async () => {
        throw failure
      }),
    )

    expect(error).toBe(failure)
    expect(releases()).toEqual([])
  })

  it.each([
    ['prepaid', { prepaid: true, source: 'broadcast' as const }],
    ['uncharged', { templateCategory: 'Utility' }],
  ])('never releases a %s send', async (_name, over) => {
    answer('ok', 'active', null)

    await expect(
      withSendPermit(ctx(over), async () => {
        throw new Error('failed')
      }),
    ).rejects.toThrow('failed')

    expect(h.rpc).toHaveBeenCalledWith(
      'authorize_send',
      expect.objectContaining({ p_prepaid: 'prepaid' in over }),
    )
    expect(releases()).toEqual([])
  })

  it('authorises once for two attempts under one permit', async () => {
    h.meta.sendTemplateMessage.mockImplementationOnce(async ({ onRequest }) => {
      onRequest()
      throw new Error('recipient not allowed')
    })

    await withSendPermit(ctx(), async (sender) => {
      await sender.template(templateArgs).catch(() => {})
      return sender.template({ ...(templateArgs as object), to: '9109800000001' } as never)
    })

    expect(h.meta.sendTemplateMessage).toHaveBeenCalledTimes(2)
    expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(['authorize_send'])
  })
  const USER_ID = 'IN.13491208655302741918'

  it.each([
    ['another number', '919800000001', '919800000002'],
    ['a formatted number', '919800000001', '+919800000001'],
    ['another user id', USER_ID, 'IN.99999999999999999999'],
    ['an altered user id', USER_ID, 'I0N.13491208655302741918'],
    ['no address', '919800000001', undefined],
    ['any address when none was authorised', null, '919800000001'],
    ['an empty address', '', ''],
  ])('refuses %s without calling Meta', async (_name, phone, to) => {
    for (const [method, kind, metaName] of METHODS) {
      await expect(
        withSendPermit(ctx({ kind, phone }), (sender) =>
          sender[method]({ accountId: 'acc-1', to } as never),
        ),
      ).rejects.toThrow('address')
      expect(h.meta[metaName]).not.toHaveBeenCalled()
    }
  })

  it.each([
    ['a trunk 0 form of the number', '919800000001', '9109800000001'],
    ['the number without its trunk 0', '9109800000001', '919800000001'],
    ['a padded number', '919800000001', ' 919800000001 '],
    ['a padded user id', USER_ID, ` ${USER_ID} `],
    ['the user id of a padded one', ` ${USER_ID} `, USER_ID],
  ])('sends to %s', async (_name, phone, to) => {
    await withSendPermit(ctx({ kind: 'session', phone }), (sender) =>
      sender.text({ to } as never),
    )

    expect(h.meta.sendTextMessage).toHaveBeenCalledWith({ to })
  })

  it.each([
    ['template', 'template', 'sendTemplateMessage', 'acc-2'],
    ['template', 'template', 'sendTemplateMessage', undefined],
    ['media', 'session', 'sendMediaMessage', 'acc-2'],
    ['media', 'session', 'sendMediaMessage', undefined],
  ] as const)(
    'sender.%s on a %s permit (%s) refuses account %s without calling Meta',
    async (method, kind, metaName, accountId) => {
      await expect(
        withSendPermit(ctx({ kind }), (sender) =>
          sender[method]({ accountId, to: '919800000001' } as never),
        ),
      ).rejects.toThrow('account')

      expect(h.meta[metaName]).not.toHaveBeenCalled()
    },
  )

  it('gives the unit back once when the work swallows a failure before the request', async () => {
    h.meta.sendTemplateMessage.mockRejectedValue(new Error('could not build'))

    await expect(
      withSendPermit(ctx(), async (sender) => {
        await sender.template(templateArgs).catch(() => {})
        await sender.template(templateArgs).catch(() => {})
        return 'swallowed'
      }),
    ).resolves.toBe('swallowed')

    expect(releases()).toEqual([
      ['release_quota', { p_account_id: 'acc-1', p_period_start: PERIOD, p_n: 1 }],
    ])
  })

  it.each([
    ['the request was handed to Meta', () => rejectAfterRequest(new Error('Meta said no'))],
    [
      'the delivery is unknown',
      () => h.meta.sendTemplateMessage.mockRejectedValue(new MetaUnknownDeliveryError('unknown')),
    ],
  ])('keeps the unit when the work swallows a failure and %s', async (_name, fail) => {
    fail()

    await withSendPermit(ctx(), async (sender) => {
      await sender.template(templateArgs).catch(() => {})
    })

    expect(releases()).toEqual([])
  })

  it('keeps the unit after a send that reached Meta', async () => {
    h.meta.sendTemplateMessage.mockImplementation(async ({ onRequest }) => {
      onRequest()
      return { messageId: 'wamid.1' }
    })

    await withSendPermit(ctx(), (sender) => sender.template(templateArgs))

    expect(releases()).toEqual([])
  })
  const textArgs = { to: '919800000001' } as never

  /** A promise and the function that settles it. */
  const held = () => {
    let open!: () => void
    const wait = new Promise<void>((resolve) => (open = resolve))
    return { wait, open }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  it.each([
    ['returned', false],
    ['thrown', true],
  ])('refuses every method once the work has %s', async (_name, fail) => {
    for (const [method, kind, metaName] of METHODS) {
      let kept!: Sender

      await withSendPermit(ctx({ kind }), async (sender) => {
        kept = sender
        if (fail) throw new Error('failed')
      }).catch(() => {})

      await expect(
        kept[method]({ accountId: 'acc-1', to: '919800000001' } as never),
      ).rejects.toThrow('closed')
      expect(h.meta[metaName]).not.toHaveBeenCalled()
    }
  })

  it('stops a template still being prepared when the work ends, and gives the unit back', async () => {
    const preparing = held()
    const request = vi.fn()
    h.meta.sendTemplateMessage.mockImplementation(async ({ onRequest }) => {
      await preparing.wait
      onRequest()
      request()
      return { messageId: 'wamid.1' }
    })
    const settled = vi.fn()

    // Not awaited, and its promise is dropped.
    const run = withSendPermit(ctx(), async (sender) => {
      void sender.template(templateArgs)
    }).then(settled)
    await tick()

    expect(settled).not.toHaveBeenCalled()
    expect(releases()).toEqual([])
    preparing.open()
    await run

    expect(request).not.toHaveBeenCalled()
    expect(releases()).toHaveLength(1)
  })

  it('waits for a template already handed to Meta, and keeps the unit', async () => {
    const answering = held()
    h.meta.sendTemplateMessage.mockImplementation(async ({ onRequest }) => {
      onRequest()
      await answering.wait
      throw new Error('Meta said no')
    })
    const settled = vi.fn()

    const run = withSendPermit(ctx(), async (sender) => {
      void sender.template(templateArgs)
      throw new Error('work failed')
    }).catch(settled)
    await tick()

    expect(settled).not.toHaveBeenCalled()
    answering.open()
    await run

    expect(settled).toHaveBeenCalledWith(new Error('work failed'))
    expect(releases()).toEqual([])
  })

  it.each(METHODS)('sender.%s sends once only under a %s permit', async (method, kind, metaName) => {
    const args = { accountId: 'acc-1', to: '919800000001' } as never

    await withSendPermit(ctx({ kind }), async (sender) => {
      await sender[method](args)
      await expect(sender[method](args)).rejects.toThrow('already')
    })

    expect(h.meta[metaName]).toHaveBeenCalledTimes(1)
  })

  it('lets one of two concurrent sends through', async () => {
    const outcomes = await withSendPermit(ctx({ kind: 'session' }), (sender) =>
      Promise.allSettled([sender.text(textArgs), sender.text(textArgs)]),
    )

    expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected'])
    expect(h.meta.sendTextMessage).toHaveBeenCalledTimes(1)
  })

  it('refuses another send after an unknown delivery', async () => {
    h.meta.sendTextMessage.mockRejectedValueOnce(new MetaUnknownDeliveryError('unknown'))

    await withSendPermit(ctx({ kind: 'session' }), async (sender) => {
      await expect(sender.text(textArgs)).rejects.toThrow('unknown')
      await expect(sender.text(textArgs)).rejects.toThrow('already')
    })

    expect(h.meta.sendTextMessage).toHaveBeenCalledTimes(1)
  })

  it('holds to what was authorised when the caller changes the context', async () => {
    const context = ctx()
    h.rpc.mockImplementation(async (name: string) => {
      if (name !== 'authorize_send') return { data: null, error: null }
      Object.assign(context, { accountId: 'acc-2', phone: '919800000002' })
      return { data: { result: 'ok', status: 'active', period: PERIOD }, error: null }
    })

    await withSendPermit(context, async (sender) => {
      Object.assign(context, { accountId: 'acc-3', phone: '919800000003', kind: 'session' })
      for (const [accountId, to] of [
        ['acc-2', '919800000001'],
        ['acc-1', '919800000002'],
        ['acc-3', '919800000003'],
      ]) {
        await expect(sender.template({ accountId, to } as never)).rejects.toThrow('authorised')
      }
      await expect(sender.text(textArgs)).rejects.toThrow('does not fit')
    })

    expect(h.meta.sendTemplateMessage).not.toHaveBeenCalled()
    expect(releases()).toEqual([
      ['release_quota', { p_account_id: 'acc-1', p_period_start: PERIOD, p_n: 1 }],
    ])
  })

  it('words a plan refusal for the account it asked about', async () => {
    const context = ctx()
    h.rpc.mockImplementation(async () => {
      context.accountId = 'acc-2'
      return { data: { result: 'plan_limit_broadcast_recipients' }, error: null }
    })

    await expect(withSendPermit(context, vi.fn())).rejects.toThrow('plan')

    expect(h.loadPlanLimit).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'plan_limit_broadcast_recipients',
    )
  })

  it.each(['+919800000001', '91 98000 00001', '91-9800000001', 'IN.x'])(
    'refuses to send to %j, which is neither digits nor a user id',
    async (phone) => {
      await expect(
        withSendPermit(ctx({ kind: 'session', phone }), (sender) =>
          sender.text({ to: phone } as never),
        ),
      ).rejects.toThrow('address')

      expect(h.meta.sendTextMessage).not.toHaveBeenCalled()
    },
  )

  const withRow = (category: string | null, row: object = {}) =>
    ({
      ...(templateArgs as object),
      language: 'en',
      template: { category, language: 'en', meta_template_id: 'meta-1', ...row },
    }) as never

  it.each([
    ['of another language', { language: 'en_US' }],
    ['Meta never accepted', { meta_template_id: null }],
  ])('takes a Utility row %s as Marketing', async (_name, row) => {
    await expect(
      withSendPermit(ctx({ templateCategory: 'Utility' }), (sender) =>
        sender.template(withRow('Utility', row)),
      ),
    ).rejects.toThrow('category')

    await withSendPermit(ctx({ templateCategory: 'Marketing' }), (sender) =>
      sender.template(withRow('Utility', row)),
    )

    expect(h.meta.sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Marketing', 'Utility'],
    [null, 'Utility'],
    ['Utility', 'Marketing'],
    ['Utility', null],
    [null, null],
  ])('refuses a template row of category %s under %s', async (row, authorised) => {
    await expect(
      withSendPermit(ctx({ templateCategory: authorised }), (sender) =>
        sender.template(withRow(row)),
      ),
    ).rejects.toThrow('category')

    expect(h.meta.sendTemplateMessage).not.toHaveBeenCalled()
    expect(releases()).toHaveLength(1)
  })

  it.each([
    ['Utility', 'Utility'],
    [null, 'Marketing'],
  ])('sends a template row of category %s under %s', async (row, authorised) => {
    await withSendPermit(ctx({ templateCategory: authorised }), (sender) =>
      sender.template(withRow(row)),
    )

    expect(h.meta.sendTemplateMessage).toHaveBeenCalledTimes(1)
  })
})
