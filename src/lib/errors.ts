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

/** The error's message when it was written for the user, else `fallback`. */
export function publicErrorText(error: unknown, fallback: string): string {
  return error instanceof UserFacingError ? error.message : fallback
}

/** A safe line for the server log: name and code of an unknown error. */
export function errorForLog(error: unknown): string {
  if (error instanceof UserFacingError) return `${error.name}: ${error.message}`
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
