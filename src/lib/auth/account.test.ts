import { afterEach, describe, expect, it, vi } from "vitest";

// getCurrentAccount resolves the caller's account context. The
// regression this file guards: account loading must NOT
// depend on a PostgREST embedded FK join (`accounts!inner`), because a
// stale schema cache makes that embed fail hard and blanks the whole
// context. It must instead read the profile and then the account with
// two plain point queries.

// ------------------------------------------------------------
// Chainable Supabase query-builder mock. Each `.from(table)` hands back
// a thenable builder pre-loaded with the result queued for that table,
// so we can assert which tables were queried and with what filters.
// ------------------------------------------------------------
interface BuilderCall {
  table: string;
  columns?: string;
  eqArgs: [string, unknown][];
}

function makeClient(opts: {
  user: { id: string } | null;
  userErr?: unknown;
  byTable: Record<string, { data: unknown; error: unknown }>;
}) {
  const calls: BuilderCall[] = [];

  const from = (table: string) => {
    const call: BuilderCall = { table, eqArgs: [] };
    calls.push(call);
    const builder = {
      select(columns: string) {
        call.columns = columns;
        return builder;
      },
      eq(col: string, val: unknown) {
        call.eqArgs.push([col, val]);
        return builder;
      },
      maybeSingle() {
        return Promise.resolve(
          opts.byTable[table] ?? { data: null, error: null },
        );
      },
    };
    return builder;
  };

  return {
    calls,
    client: {
      auth: {
        getUser: () =>
          Promise.resolve({
            data: { user: opts.user },
            error: opts.userErr ?? null,
          }),
      },
      from,
    },
  };
}

const createClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => createClient(),
}));

const {
  getCurrentAccount,
  getCurrentAccountAnyState,
  requireRole,
  requireRoleAnyState,
  requireWritable,
  toErrorResponse,
  UnauthorizedError,
  ForbiddenError,
} = await import("./account");

afterEach(() => {
  vi.clearAllMocks();
});

describe("getCurrentAccount", () => {
  it("resolves context via a plain accounts lookup, not an embedded join", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "owner" },
          error: null,
        },
        accounts: {
          data: { id: "acct-1", name: "Acme", status: "active" },
          error: null,
        },
      },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    expect(ctx).toMatchObject({
      userId: "user-1",
      accountId: "acct-1",
      role: "owner",
      account: { id: "acct-1", name: "Acme" },
    });

    // Two queries: profiles by user_id, then accounts by id. Neither
    // selects an embedded relationship — the regression guard.
    expect(calls.map((c) => c.table)).toEqual(["profiles", "accounts"]);
    expect(calls[0].columns).not.toMatch(/accounts!/);
    expect(calls[0].eqArgs).toEqual([["user_id", "user-1"]]);
    expect(calls[1].columns).not.toMatch(/accounts!/);
    expect(calls[1].eqArgs).toEqual([["id", "acct-1"]]);
    // Without this column every status check reads "unknown" and refuses.
    expect(calls[1].columns?.split(",").map((c) => c.trim())).toContain("status");
  });

  it("throws UnauthorizedError when there is no session", async () => {
    const { client } = makeClient({ user: null, byTable: {} });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("maps a profiles query error to 'Could not load account context'", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Could not load account context",
    );
  });

  it("maps an accounts query error to 'Could not load account context'", async () => {
    // The exact #294 shape if the embed were still in play, but now on
    // the decoupled accounts lookup: profile resolves, account read errors.
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "admin" },
          error: null,
        },
        accounts: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    const err = await getCurrentAccount().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe("Could not load account context");
  });

  it("rejects a profile not linked to an account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: { account_id: null, account_role: null }, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });

  it("rejects an account_id that resolves to no readable account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "viewer" },
          error: null,
        },
        accounts: { data: null, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });
});

describe("account status", () => {
  function signedIn(status: unknown, role = "owner") {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: role },
          error: null,
        },
        accounts: { data: { id: "acct-1", name: "Acme", status }, error: null },
      },
    });
    createClient.mockReturnValue(client);
  }

  async function refusal(p: Promise<unknown>) {
    const err = await p.then(
      () => {
        throw new Error("expected a refusal");
      },
      (e: unknown) => e,
    );
    const res = toErrorResponse(err);
    return { status: res.status, body: await res.json() };
  }

  it("requireWritable refuses a suspended account with 403 account_suspended", async () => {
    signedIn("suspended");
    expect(await refusal(requireWritable())).toEqual({
      status: 403,
      body: {
        error: "Your organization is suspended.",
        code: "account_suspended",
      },
    });
  });

  it("requireWritable gives the same context as requireRole when writable", async () => {
    for (const status of ["trial", "active", "past_due"]) {
      signedIn(status, "agent");
      const written = await requireWritable("agent");
      expect(written).toMatchObject({
        userId: "user-1",
        accountId: "acct-1",
        role: "agent",
        account: { id: "acct-1", name: "Acme" },
        lifecycleStatus: status,
      });
      expect(written).toEqual({
        ...(await requireRole("agent")),
        supabase: written.supabase,
      });
    }
  });

  it("requireWritable refuses every other status with its code", async () => {
    for (const [status, code] of [
      ["created", "account_pending"],
      ["pending", "account_pending"],
      ["cancelled", "account_cancelled"],
      ["bogus", "account_suspended"],
      [undefined, "account_suspended"],
    ] as const) {
      signedIn(status);
      const { status: http, body } = await refusal(requireWritable());
      expect(http, String(status)).toBe(403);
      expect(body.code, String(status)).toBe(code);
    }
  });

  it("requireRole and getCurrentAccount refuse cancelled with account_cancelled", async () => {
    signedIn("cancelled");
    for (const check of [requireRole("viewer"), getCurrentAccount()]) {
      const { status, body } = await refusal(check);
      expect(status).toBe(403);
      expect(body.code).toBe("account_cancelled");
    }
  });

  it("requireRole and getCurrentAccount allow suspended and pending", async () => {
    for (const status of ["suspended", "pending", "created"]) {
      signedIn(status);
      await expect(requireRole("owner")).resolves.toMatchObject({
        accountId: "acct-1",
      });
      await expect(getCurrentAccount()).resolves.toMatchObject({
        accountId: "acct-1",
      });
    }
  });

  it("refuses an unknown or missing status, even for reading", async () => {
    for (const status of ["bogus", null, undefined]) {
      signedIn(status);
      await expect(getCurrentAccount()).rejects.toBeInstanceOf(ForbiddenError);
      await expect(requireRole("viewer")).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it("checks the role before the status", async () => {
    for (const status of ["suspended", "cancelled"]) {
      for (const check of [requireWritable, requireRole]) {
        signedIn(status, "viewer");
        const { status: http, body } = await refusal(check("admin"));
        expect(http).toBe(403);
        expect(body.code).toBeUndefined();
        expect(body.error).toMatch(/Admin/i);
      }
    }
  });

  it("getCurrentAccountAnyState answers for a cancelled account", async () => {
    signedIn("cancelled");
    await expect(getCurrentAccountAnyState()).resolves.toMatchObject({
      accountId: "acct-1",
      lifecycleStatus: "cancelled",
    });
  });
});

describe("requireRoleAnyState", () => {
  function signedIn(role: string) {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: role },
          error: null,
        },
        accounts: {
          data: { id: "acct-1", name: "Acme", status: "cancelled" },
          error: null,
        },
      },
    });
    createClient.mockReturnValue(client);
  }

  it("answers for a cancelled account when the role is enough", async () => {
    signedIn("admin");
    await expect(requireRoleAnyState("admin")).resolves.toMatchObject({
      accountId: "acct-1",
      lifecycleStatus: "cancelled",
    });
  });

  it("still refuses a role below the minimum", async () => {
    signedIn("agent");
    await expect(requireRoleAnyState("admin")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});
