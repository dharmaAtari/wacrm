// The AI settings key fields show a mask in place of a saved key. Only what the
// user types counts as a change: focusing a field must not touch the key.

/** The field's new text, without what is left of the mask. */
export function typedKey(value: string): string {
  return value.replaceAll('•', '')
}

/** undefined = leave the saved key unchanged. */
export function chatKeyPayload(value: string, edited: boolean): string | undefined {
  return edited ? value.trim() : undefined
}

/** undefined = leave the saved key unchanged; null = clear it. */
export function embeddingsKeyPayload(
  value: string,
  edited: boolean,
): string | null | undefined {
  return edited ? value.trim() || null : undefined
}
