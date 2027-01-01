// What an error may say in a response, a stored log or the server log.
//
// An error's text can quote what it was working on: a database error quotes
// the row, and `fetch` quotes a malformed Authorization header, key and all.
// Only Meta's own answers and errors we wrote for the user pass their text on.

/** An error whose message was written for the user. */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserFacingError'
  }
}

/**
 * Meta did not say what became of a request. It may still have been carried
 * out, so a send that ends this way is of unknown delivery, not failed.
 */
export class MetaUnknownDeliveryError extends UserFacingError {
  constructor(message: string) {
    super(message)
    this.name = 'MetaUnknownDeliveryError'
  }
}

/** Meta did not answer in time. */
export class MetaTimeoutError extends MetaUnknownDeliveryError {
  constructor(message: string) {
    super(message)
    this.name = 'MetaTimeoutError'
  }
}

/** The error's message when it was written for the user, else `fallback`. */
export function publicErrorText(error: unknown, fallback: string): string {
  return error instanceof UserFacingError ? error.message : fallback
}

/**
 * A provider's text with the secret it may quote taken out: the one that
 * was sent, and anything shaped like a Meta token or an `sk-` API key.
 */
export function redactSecret(text: string, secret?: string | null): string {
  // A very short value would also match ordinary words.
  const withoutSent =
    secret && secret.length >= 8 ? text.replaceAll(secret, '[redacted]') : text
  return withoutSent.replace(
    /\b(EA[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})/g,
    '[redacted]'
  )
}

/**
 * A safe line for the server log: name and code only. No message, not even
 * ours, since it can quote message text or a phone number.
 */
export function errorForLog(error: unknown): string {
  const { code, cause } = (error ?? {}) as {
    code?: unknown
    cause?: { code?: unknown }
  }
  const reason = cause?.code ?? code
  if (error instanceof Error) {
    return reason ? `${error.name} (${reason})` : error.name
  }
  return typeof reason === 'string' ? reason : typeof error
}

/** True for a value that cannot go into an HTTP header. */
export function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}
