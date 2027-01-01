// What "Test API Connection" may tell the user, from the answer of
// GET /api/whatsapp/config.

export type ConnectionTestOutcome =
  /** Meta was asked and answered. */
  | 'connected'
  /** The account may not write, so Meta was not asked. Never a success. */
  | 'not_checked'
  | 'rate_limited'
  | 'failed'

export function connectionTestOutcome(
  httpStatus: number,
  payload: { connected?: boolean; live_check?: boolean },
): ConnectionTestOutcome {
  if (httpStatus === 429) return 'rate_limited'
  if (payload.live_check === false) return 'not_checked'
  return payload.connected ? 'connected' : 'failed'
}
