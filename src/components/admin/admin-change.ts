import {
  changeOutcome,
  type ChangeOutcome,
  type OrganizationAction,
} from '@/lib/admin/organization-actions'
import { saveOutcome, type SaveOutcome } from '@/lib/admin/platform-views'

/** The code went out of date while the page was open. */
export function goToMfa() {
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- the server decides again on a full load
  window.location.href = '/admin/mfa'
}

/** One change to an organization. Sends the browser to two-factor itself. */
export async function sendChange(
  action: OrganizationAction,
  url: string,
  method: 'POST' | 'PATCH',
  body: unknown,
): Promise<ChangeOutcome> {
  let outcome: ChangeOutcome
  try {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    outcome = changeOutcome(action, response.status, await response.json().catch(() => null))
  } catch {
    outcome = { kind: 'error', key: 'network', fields: [] }
  }
  if (outcome.kind === 'mfa') goToMfa()
  return outcome
}

/** A change to a plan or the settings. Sends the browser to two-factor itself. */
export async function sendPlatformChange(
  url: string,
  changes: Record<string, unknown>,
): Promise<SaveOutcome> {
  let outcome: SaveOutcome
  try {
    const response = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
    })
    outcome = saveOutcome(response.status, await response.json().catch(() => null))
  } catch {
    outcome = { kind: 'error', key: 'network', fields: [] }
  }
  if (outcome.kind === 'mfa') goToMfa()
  return outcome
}
