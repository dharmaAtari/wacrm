// A fake of the reads behind a plan refusal: the limit and what is used.

export interface FakeLimits {
  /** What `account_limit` answers; null is "cannot be told". */
  limit: number | null
  contacts?: number
  members?: number
  automations?: number
  flows?: number
  invitations?: number
  /** The account an invitation token belongs to. */
  inviteAccountId?: string
}

export function fakeLimitDb(limits: FakeLimits) {
  const calls: { table: string; column: string; value: unknown }[] = []
  const rpcCalls: { name: string; args: unknown }[] = []
  const counts: Record<string, number> = {
    profiles: limits.members ?? 0,
    automations: limits.automations ?? 0,
    flows: limits.flows ?? 0,
    account_invitations: limits.invitations ?? 0,
  }

  const from = (table: string) => {
    const chain = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        calls.push({ table, column, value })
        return chain
      },
      is: () => chain,
      gt: () => chain,
      maybeSingle: async () => ({
        data:
          table === 'account_usage'
            ? { contacts_count: limits.contacts ?? 0 }
            : limits.inviteAccountId
              ? { account_id: limits.inviteAccountId }
              : null,
        error: null,
      }),
      then: (resolve: (r: unknown) => unknown) =>
        resolve({ count: counts[table] ?? 0, error: null }),
    }
    return chain
  }

  return {
    calls,
    rpcCalls,
    from,
    rpc: async (name: string, args: unknown) => {
      rpcCalls.push({ name, args })
      return { data: limits.limit, error: null }
    },
  }
}

/** What PostgREST answers when a trigger of migration 084 refuses. */
export const limitError = (code: string) => ({
  code: '23514',
  message: code,
  hint: code,
})

/** A check constraint that has nothing to do with plans. */
export const otherCheckError = {
  code: '23514',
  message: 'new row for relation violates check constraint "x_check"',
  hint: null,
}
