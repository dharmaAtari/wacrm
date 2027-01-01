/**
 * Whether a failed answer from `/api/whatsapp/send` proves the message did not
 * go. Only then may its attachment be deleted: Meta fetches the file by its
 * link, so a message that is still on its way needs it.
 *
 * Our server's refusals (4xx) and Meta's own (502) prove it. A 504 is
 * `meta_timeout`, a 500 can come after Meta accepted the message, and an
 * answer without our error text may be a proxy that lost the real one.
 */
export function definitelyNotSent(status: number, body: unknown): boolean {
  if (typeof (body as { error?: unknown } | null)?.error !== 'string') return false
  return status === 502 || (status >= 400 && status < 500 && status !== 408)
}
