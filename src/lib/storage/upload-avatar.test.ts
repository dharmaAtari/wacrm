import { describe, expect, it, vi } from 'vitest'

import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'

import { mediaProxyUrl } from './media-ref'
import { uploadAvatar } from './upload-avatar'

const USER = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-2222-3333-4444-555555555555'
const file = new File(['x'], 'Me.PNG', { type: 'image/png' })

type Reply = { data: unknown; error: unknown }

const client = ({
  avatarUrl = null as string | null,
  names = [] as string[],
  profile,
  list,
  uploadError = null as { message: string } | null,
}: {
  avatarUrl?: string | null
  names?: string[]
  profile?: () => Promise<Reply>
  list?: () => Promise<Reply>
  uploadError?: { message: string } | null
} = {}) => {
  const order: string[] = []
  const remove = vi.fn<(paths: string[]) => Promise<{ error: null }>>(async () => {
    order.push('remove')
    return { error: null }
  })
  const upload = vi.fn<
    (path: string, file: File, options: unknown) => Promise<{ error: unknown }>
  >(async () => {
    order.push('upload')
    return { error: uploadError }
  })
  const supabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle:
            profile ?? (async () => ({ data: { avatar_url: avatarUrl }, error: null })),
        }),
      }),
    }),
    storage: {
      from: () => ({
        list:
          list ??
          (async () => ({
            data: names.map((name) => ({ name, id: `id-${name}` })),
            error: null,
          })),
        remove,
        upload,
      }),
    },
  } as unknown as Parameters<typeof uploadAvatar>[0]
  return { supabase, order, remove, upload }
}

describe('uploadAvatar', () => {
  it('clears older files before uploading, keeping the one the profile uses', async () => {
    const c = client({
      avatarUrl: mediaProxyUrl('avatars', `${USER}/avatar-2.png`),
      names: ['avatar-1.png', 'avatar-2.png', 'avatar-3.png'],
    })

    const path = await uploadAvatar(c.supabase, USER, file, 500)

    expect(path).toBe(`${USER}/avatar-500.png`)
    expect(c.order).toEqual(['remove', 'upload'])
    expect(c.remove).toHaveBeenCalledWith([`${USER}/avatar-1.png`, `${USER}/avatar-3.png`])
    expect(c.upload.mock.calls[0][0]).toBe(path)
  })

  it('keeps the current file when the profile holds an old public URL', async () => {
    const c = client({
      avatarUrl: `https://x.supabase.co/storage/v1/object/public/avatars/${USER}/avatar-2.png?v=1`,
      names: ['avatar-1.png', 'avatar-2.png'],
    })

    await uploadAvatar(c.supabase, USER, file)

    expect(c.remove).toHaveBeenCalledWith([`${USER}/avatar-1.png`])
  })

  it.each([
    ['there is no avatar', null],
    ['the avatar is a picture elsewhere', 'https://example.com/me.png'],
    ["the avatar points into someone else's folder", mediaProxyUrl('avatars', `${OTHER}/avatar-1.png`)],
  ])("removes only the person's own files when %s", async (_name, avatarUrl) => {
    const c = client({ avatarUrl, names: ['avatar-1.png'] })

    await uploadAvatar(c.supabase, USER, file)

    expect(c.remove).toHaveBeenCalledWith([`${USER}/avatar-1.png`])
  })

  it.each([
    ['is refused', async () => ({ data: null, error: new Error('no') })],
    ['finds no row', async () => ({ data: null, error: null })],
    ['throws', async (): Promise<Reply> => { throw new Error('offline') }],
  ])('removes nothing, and still uploads, when reading the profile %s', async (_name, profile) => {
    const c = client({ profile, names: ['avatar-1.png'] })

    const path = await uploadAvatar(c.supabase, USER, file)

    expect(path).not.toBeNull()
    expect(c.remove).not.toHaveBeenCalled()
    expect(c.upload).toHaveBeenCalledOnce()
  })

  it('still uploads when the cleanup fails', async () => {
    const c = client({ list: async () => { throw new Error('offline') } })

    expect(await uploadAvatar(c.supabase, USER, file)).not.toBeNull()
    expect(c.upload).toHaveBeenCalledOnce()
  })

  it('answers null, with none of the storage text, when the upload is refused', async () => {
    const c = client({ uploadError: { message: 'new row violates row-level security policy' } })

    expect(await uploadAvatar(c.supabase, USER, file)).toBeNull()
  })

  it.each(Object.entries({ en, es, pt, ko }))(
    'has a %s failure message with no room for storage text',
    (_locale, messages) => {
      expect(messages.Settings.profile.uploadFailed).not.toContain('{')
    },
  )
})
