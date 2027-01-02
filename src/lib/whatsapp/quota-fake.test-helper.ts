// A fake database for the broadcast quota: `reserve_quota`, `release_quota`
// and the reads behind a refusal, plus fixed rows for any other table and the
// send gate's `authorize_send`.

export const PERIOD = '2027-01-01'

export function quotaFake(tables: Record<string, unknown> = {}) {
  const state = {
    /** null: the plan has no room. */
    period: PERIOD as string | null,
    reserveError: null as { code: string; message: string } | null,
    reserveThrows: false,
    reserved: [] as unknown[],
    released: [] as unknown[],
    /** Calls of any other database function. */
    rpcs: [] as string[],
    updates: [] as { table: string; row: Record<string, unknown> }[],
    /** The `eq` and `in` filters of each update, in the order of `updates`. */
    updateFilters: [] as unknown[][][],
    /** What each `authorize_send` call was asked. */
    asked: [] as Record<string, unknown>[],
    /** The gate's answer to one call; throw to make it unable to answer. */
    permit: (() => ({ result: 'ok', status: 'active', period: null })) as (
      args: Record<string, unknown>,
    ) => unknown,
    rpcResult: { data: null as unknown, error: null as unknown },
  }

  const from = (table: string) => {
    const rows = {
      accounts: { plans: { broadcast_quota_period: 'month' } },
      usage_counters: { value: 90 },
      ...tables,
    }[table]
    const answer = () => ({
      data: rows ?? null,
      error: null,
      count: Array.isArray(rows) ? rows.length : 0,
    })
    const chain: Record<string, unknown> = {}
    const filters: unknown[][] = []
    for (const name of ['select', 'or', 'is', 'not', 'order', 'range']) {
      chain[name] = () => chain
    }
    for (const name of ['eq', 'in']) {
      chain[name] = (column: string, value: unknown) => {
        filters.push([column, value])
        return chain
      }
    }
    chain.update = (row: Record<string, unknown>) => {
      state.updates.push({ table, row })
      state.updateFilters.push(filters)
      return chain
    }
    chain.single = chain.maybeSingle = async () => {
      const a = answer()
      return { ...a, data: Array.isArray(rows) ? (rows[0] ?? null) : a.data }
    }
    chain.then = (resolve: (r: unknown) => unknown) => resolve(answer())
    return chain
  }

  const rpc = async (name: string, args: unknown) => {
    if (name === 'authorize_send') {
      state.asked.push(args as Record<string, unknown>)
      return { data: state.permit(args as Record<string, unknown>), error: null }
    }
    if (name === 'reserve_quota') {
      state.reserved.push(args)
      if (state.reserveThrows) throw new Error('connect ECONNREFUSED')
      return {
        data: state.reserveError ? null : state.period,
        error: state.reserveError,
      }
    }
    if (name === 'release_quota') {
      state.released.push(args)
      return { data: null, error: null }
    }
    if (name === 'account_limit') return { data: 100, error: null }
    state.rpcs.push(name)
    return state.rpcResult
  }

  return { state, db: { from, rpc } }
}

/** What `release_quota` is given for `n` recipients. */
export const releasedArgs = (accountId: string, n: number) => ({
  p_account_id: accountId,
  p_period_start: PERIOD,
  p_n: n,
})

/** A template whose body needs one value, so a send without it cannot be built. */
export const oneVariableTemplate = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 't',
  language: 'en_US',
  body_text: 'Hi {{1}}',
}

/** The ways a request that did leave for Meta can fail. */
export const failedRequests: [string, () => Promise<Response>][] = [
  [
    'Meta rejects it',
    async () =>
      new Response(JSON.stringify({ error: { message: 'Bad template', code: 132000 } }), {
        status: 400,
      }),
  ],
  [
    'the network times out',
    async () => {
      throw new DOMException('The operation timed out', 'TimeoutError')
    },
  ],
]
