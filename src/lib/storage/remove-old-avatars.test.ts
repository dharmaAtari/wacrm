import { describe, expect, it, vi } from 'vitest'

import { removeOldAvatars } from './remove-old-avatars'

const client = (
  list: () => unknown,
  remove: (paths: string[]) => unknown = async () => ({ error: null }),
) => {
  const calls = {
    bucket: [] as string[],
    listed: [] as string[],
    remove: vi.fn(remove),
  }
  const supabase = {
    storage: {
      from: (bucket: string) => {
        calls.bucket.push(bucket)
        return {
          list: async (folder: string) => {
            calls.listed.push(folder)
            return list()
          },
          remove: calls.remove,
        }
      },
    },
  } as unknown as Parameters<typeof removeOldAvatars>[0]
  return { supabase, calls }
}

const files = (...names: string[]) => async () => ({
  data: names.map((name) => ({ name, id: `id-${name}` })),
  error: null,
})

describe('removeOldAvatars', () => {
  it("removes every file in the person's folder but the new one", async () => {
    const { supabase, calls } = client(files('avatar-1.png', 'avatar-2.jpg', 'avatar-3.png'))

    await removeOldAvatars(supabase, 'user-1', ['user-1/avatar-3.png'])

    expect(new Set(calls.bucket)).toEqual(new Set(['avatars']))
    expect(calls.listed).toEqual(['user-1'])
    expect(calls.remove).toHaveBeenCalledWith(['user-1/avatar-1.png', 'user-1/avatar-2.jpg'])
  })

  it('removes nothing when there is nothing older, and leaves subfolders', async () => {
    const { supabase, calls } = client(async () => ({
      data: [{ name: 'avatar-1.png', id: 'x' }, { name: 'folder', id: null }],
      error: null,
    }))

    await removeOldAvatars(supabase, 'user-1', ['user-1/avatar-1.png'])

    expect(calls.remove).not.toHaveBeenCalled()
  })

  it.each([
    ['the list is refused', async () => ({ data: null, error: new Error('no') }), undefined],
    ['the list throws', async () => { throw new Error('offline') }, undefined],
    ['the removal is refused', files('old.png'), async () => ({ error: new Error('no') })],
    ['the removal throws', files('old.png'), async () => { throw new Error('offline') }],
  ])('does not fail the save when %s', async (_name, list, remove) => {
    const { supabase } = client(list, remove)

    await expect(removeOldAvatars(supabase, 'user-1', ['user-1/new.png'])).resolves.toBeUndefined()
  })
})
