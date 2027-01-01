import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import en from '@app-messages'
import es from '../../../../../messages/es.json'
import ko from '../../../../../messages/ko.json'
import pt from '../../../../../messages/pt.json'

describe('broadcast detail errors', () => {
  it('never puts a raw error message on screen', () => {
    const page = readFileSync('src/app/(dashboard)/broadcasts/[id]/page.tsx', 'utf8')
    expect(page).not.toMatch(/\b(err|bcError|delErr)\.message\b/)
  })

  it('has generic wording in every language', () => {
    for (const messages of [en, es, ko, pt]) {
      const detail: Record<string, unknown> = messages.Broadcasts.detail
      for (const key of ['loadFailed', 'resumeFailed', 'toastFailedDelete']) {
        expect(detail[key]).toEqual(expect.any(String))
        expect(detail[key]).not.toContain('{')
      }
    }
  })
})
