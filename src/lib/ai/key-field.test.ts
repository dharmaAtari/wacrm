import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { chatKeyPayload, embeddingsKeyPayload, typedKey } from './key-field'

const MASK = '••••••••••••••••'

describe('the saved key fields', () => {
  it('leaves both keys unchanged when nothing was typed', () => {
    expect(chatKeyPayload(MASK, false)).toBeUndefined()
    expect(embeddingsKeyPayload(MASK, false)).toBeUndefined()
  })

  it('sends a newly typed key', () => {
    expect(embeddingsKeyPayload(' sk-new ', true)).toBe('sk-new')
    expect(chatKeyPayload(' sk-new ', true)).toBe('sk-new')
  })

  it('takes the mask out of what is typed into a masked field', () => {
    expect(typedKey(`${MASK}s`)).toBe('s')
    expect(typedKey(`••s••`)).toBe('s')
    expect(typedKey('sk-pasted')).toBe('sk-pasted')
  })

  it('clears the embeddings key only after the user erased the field', () => {
    expect(embeddingsKeyPayload(typedKey(MASK.slice(1)), true)).toBeNull()
  })

  it('is not marked edited by focus alone', () => {
    const source = readFileSync('src/components/settings/ai-config.tsx', 'utf8')
    expect(source).not.toContain('onFocus')
  })
})
