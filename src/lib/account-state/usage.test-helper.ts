import type { AccountUsage } from './usage'

export function usageBody(over: Partial<AccountUsage> = {}): AccountUsage {
  return {
    plan: { id: 'growth', name: 'Growth' },
    users: { used: 2, limit: 8 },
    contacts: { used: 40, limit: 100 },
    active_automations: { used: 1, limit: 25 },
    broadcast_recipients: { used: 10, limit: 500, period: 'month' },
    storage_bytes: { used: 1048576, limit: 1073741824 },
    api_access: true,
    ...over,
  }
}
