import { afterEach, describe, expect, it, vi } from 'vitest'

import { addContactTag, deleteContactTag } from './tag-api'

afterEach(() => vi.unstubAllGlobals())

const GENERIC = "Couldn't update the contact's tags."

describe('contact tag requests', () => {
  it("does not show the browser's own text when the request never arrives", async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(addContactTag('c1', 't1')).rejects.toThrow(GENERIC)
  })

  it('shows the generic message when the server gives none', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })))
    await expect(deleteContactTag('c1', 't1')).rejects.toThrow(GENERIC)
  })

  it("keeps the server's translated message", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'Contacto no encontrado' }, { status: 404 })),
    )
    await expect(addContactTag('c1', 't1')).rejects.toThrow('Contacto no encontrado')
  })

  it('returns the body on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ added: true })))
    await expect(addContactTag('c1', 't1')).resolves.toEqual({ added: true })
  })
})
