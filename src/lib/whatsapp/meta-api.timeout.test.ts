import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as meta from './meta-api'
import { MetaTimeoutError, MetaUnknownDeliveryError } from '@/lib/errors'

vi.mock('@/lib/storage/media-access', () => ({
  resolveMetaMediaLink: async (link: string) => link,
}))

const auth = { accessToken: 'token-123456789' }
const number = { ...auth, phoneNumberId: '1' }
const send = { ...number, to: '15551234567' }
const waba = { ...auth, wabaId: '2' }
const buttons = [{ id: 'a', title: 'Yes' }]
const media = { ...auth, downloadUrl: 'https://lookaside.fbsbx.com/whatsapp_business/x' }

const JSON_MS = 30_000
const MEDIA_MS = 120_000

/** Every exported function that calls Meta, with the deadline each request gets. */
const calls: Record<string, { run: () => Promise<unknown>; ms: number }> = {
  verifyPhoneNumber: { run: () => meta.verifyPhoneNumber(number), ms: JSON_MS },
  checkAppSecretOwnsToken: {
    run: () => meta.checkAppSecretOwnsToken({ ...auth, appSecret: 's' }),
    ms: 10_000,
  },
  getPhoneNumberHealth: { run: () => meta.getPhoneNumberHealth(number), ms: JSON_MS },
  registerPhoneNumber: { run: () => meta.registerPhoneNumber({ ...number, pin: '123456' }), ms: JSON_MS },
  subscribeWabaToApp: { run: () => meta.subscribeWabaToApp(waba), ms: JSON_MS },
  listWabaPhoneNumbers: { run: () => meta.listWabaPhoneNumbers(waba), ms: JSON_MS },
  getSubscribedApps: { run: () => meta.getSubscribedApps(waba), ms: JSON_MS },
  sendTextMessage: { run: () => meta.sendTextMessage({ ...send, text: 'hi' }), ms: JSON_MS },
  sendMediaMessage: {
    run: () =>
      meta.sendMediaMessage({ ...send, accountId: 'a', kind: 'image', link: 'https://x.test/a.png' }),
    ms: JSON_MS,
  },
  sendTemplateMessage: {
    run: () => meta.sendTemplateMessage({ ...send, accountId: 'a', templateName: 't' }),
    ms: JSON_MS,
  },
  sendReactionMessage: {
    run: () => meta.sendReactionMessage({ ...send, targetMessageId: 'w', emoji: 'x' }),
    ms: JSON_MS,
  },
  sendTypingIndicator: { run: () => meta.sendTypingIndicator({ ...number, messageId: 'w' }), ms: JSON_MS },
  sendInteractiveButtons: {
    run: () => meta.sendInteractiveButtons({ ...send, bodyText: 'b', buttons }),
    ms: JSON_MS,
  },
  sendInteractiveList: {
    run: () =>
      meta.sendInteractiveList({
        ...send,
        bodyText: 'b',
        buttonLabel: 'Open',
        sections: [{ rows: buttons }],
      }),
    ms: JSON_MS,
  },
  uploadResumableMedia: {
    run: () =>
      meta.uploadResumableMedia({
        ...auth,
        appId: '3',
        fileName: 'a.png',
        mimeType: 'image/png',
        bytes: new Uint8Array(1),
      }),
    ms: MEDIA_MS,
  },
  submitMessageTemplate: {
    run: () => meta.submitMessageTemplate({ ...waba, payload: {} as never }),
    ms: JSON_MS,
  },
  editMessageTemplate: {
    run: () => meta.editMessageTemplate({ ...auth, metaTemplateId: '4', components: [] }),
    ms: JSON_MS,
  },
  deleteMessageTemplate: { run: () => meta.deleteMessageTemplate({ ...waba, name: 't' }), ms: JSON_MS },
  getMediaUrl: { run: () => meta.getMediaUrl({ ...auth, mediaId: '123456' }), ms: JSON_MS },
  downloadMedia: { run: () => meta.downloadMedia(media), ms: MEDIA_MS },
  openMediaStream: { run: () => meta.openMediaStream(media), ms: 10 * 60_000 },
}

const OK = {
  id: 'upload:1',
  h: 'handle',
  url: media.downloadUrl,
  messages: [{ id: 'wamid.1' }],
  data: [],
}

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(OK)))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const timeout = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')

describe('every request to Meta has a deadline', () => {
  it('covers every exported function', () => {
    const exported = Object.entries(meta)
      .filter(([name, value]) => typeof value === 'function' && !name.endsWith('Error'))
      .map(([name]) => name)
    expect(Object.keys(calls).sort()).toEqual(exported.sort())
  })

  it.each(Object.entries(calls))('%s passes a signal', async (_name, { run, ms }) => {
    const deadline = vi.spyOn(AbortSignal, 'timeout')

    await run()

    expect(fetchMock).toHaveBeenCalled()
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
    expect(deadline).toHaveBeenCalledWith(ms)
  })

  it('allows 120 seconds for the bytes of an upload, 30 to open its session', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout')

    await calls.uploadResumableMedia.run()

    expect(deadline.mock.calls).toEqual([[JSON_MS], [MEDIA_MS]])
  })
})

describe('a call that times out', () => {
  it('says a send may have been delivered', async () => {
    fetchMock.mockRejectedValue(timeout())

    const error = await calls.sendTextMessage.run().catch((e: Error) => e as Error)

    expect(error).toBeInstanceOf(MetaTimeoutError)
    expect((error as Error).message).toContain('may have been delivered')
  })

  it('is the same when the answer stalls after its headers', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.reject(timeout()),
    })

    await expect(calls.sendTextMessage.run()).rejects.toThrow(MetaTimeoutError)
  })

  it('does not speak of delivery for a call that sends nothing', async () => {
    fetchMock.mockRejectedValue(timeout())

    const error = await calls.verifyPhoneNumber.run().catch((e: Error) => e as Error)

    expect(error).toBeInstanceOf(MetaTimeoutError)
    expect((error as Error).message).not.toContain('delivered')
  })

  it('leaves a network failure of another call as it was', async () => {
    const reset = new TypeError('fetch failed')
    fetchMock.mockRejectedValue(reset)

    await expect(calls.verifyPhoneNumber.run()).rejects.toBe(reset)
  })
})

const network = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) })

const failure = () => calls.sendTextMessage.run().catch((e: Error) => e as Error)

describe('a send with no clear answer', () => {
  it.each([
    ['the connection is reset', () => Promise.reject(network('ECONNRESET'))],
    ['the socket closes', () => Promise.reject(network('UND_ERR_SOCKET'))],
    ['the failure has no code', () => Promise.reject(new TypeError('fetch failed'))],
    ['the body cannot be read', async () => new Response('<html>ok</html>')],
    ['there is no message id', async () => Response.json({ messages: [] })],
    ['the answer is empty', async () => Response.json(null)],
    ['a gateway fails without Meta', async () => new Response('<html>502</html>', { status: 502 })],
    ['the request times out upstream', async () => new Response('', { status: 408 })],
  ])('is of unknown delivery when %s', async (_name, answer) => {
    fetchMock.mockImplementation(answer)

    const error = await failure()

    expect(error).toBeInstanceOf(MetaUnknownDeliveryError)
    expect(error).toHaveProperty('message', expect.stringContaining('may have been delivered'))
  })

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])(
    'is a plain failure on %s, which proves nothing was sent',
    async (code) => {
      const refused = network(code)
      fetchMock.mockRejectedValue(refused)

      await expect(calls.sendTextMessage.run()).rejects.toBe(refused)
    },
  )

  it.each([400, 500])('is a failure when Meta answers %i with its error', async (status) => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { message: 'Template is paused', code: 132015 } }, { status }),
    )

    const error = await failure()

    expect(error).toBeInstanceOf(meta.MetaApiError)
  })

  it('is a plain failure when the request cannot be built', async () => {
    const error = await meta
      .sendTextMessage({ ...send, accessToken: 'bad\ntoken', text: 'hi' })
      .catch((e: Error) => e as Error)

    expect(error).not.toBeInstanceOf(MetaUnknownDeliveryError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('a 408 that carries a Meta error code', () => {
  it('is Meta refusing, not unknown delivery', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { message: 'no', code: 131000 } }, { status: 408 }),
    )

    const error = await failure()

    expect(error).not.toBeInstanceOf(MetaUnknownDeliveryError)
    expect(error).toHaveProperty('code', 131000)
  })
})
