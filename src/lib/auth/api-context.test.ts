import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generateApiKey } from "@/lib/api-keys/keys";
import type { ApiKeyRow } from "@/lib/api-keys/store";
import { API_SCOPES } from "@/lib/api-keys/scopes";
import { ApiError } from "@/lib/api/v1/respond";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

// Mock the service-role client factory. The only call made through it here
// is the plan's API access check.
const rpc = vi.fn<
  (name: string, args: unknown) => Promise<{ data: unknown; error: unknown }>
>();
vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    rpc: (name: string, args: unknown) => rpc(name, args),
  }),
}));

// Mock the store so we control which row a hash resolves to.
const findActiveKeyByHash = vi.fn<(hash: string) => Promise<ApiKeyRow | null>>();
const touchLastUsed = vi.fn();
vi.mock("@/lib/api-keys/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-keys/store")>()),
  findActiveKeyByHash: (hash: string) => findActiveKeyByHash(hash),
  touchLastUsed: (id: string, accountId: string) => touchLastUsed(id, accountId),
}));

// Import AFTER the mocks are registered.
const { requireApiKey } = await import("./api-context");

const KEY = generateApiKey().plaintext;

function reqWith(authHeader?: string): Request {
  return new Request("https://crm.example.com/api/v1/me", {
    headers: authHeader ? { authorization: authHeader } : {},
  });
}

function row(overrides: Partial<ApiKeyRow> = {}): ApiKeyRow {
  return {
    id: "key-1",
    account_id: "acct-1",
    created_by: "user-1",
    name: "Test key",
    scopes: ["messages:send"],
    expires_at: null,
    revoked_at: null,
    account_status: 'active',
    ...overrides,
  };
}

beforeEach(() => {
  __resetRateLimitForTests();
  findActiveKeyByHash.mockReset();
  touchLastUsed.mockReset();
  rpc.mockReset();
  rpc.mockResolvedValue({ data: true, error: null });
});

afterEach(() => {
  __resetRateLimitForTests();
});

async function expectApiError(p: Promise<unknown>, code: string, status: number) {
  await expect(p).rejects.toBeInstanceOf(ApiError);
  await p.catch((e: unknown) => {
    const err = e as ApiError;
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  });
}

describe("requireApiKey", () => {
  it("401s when no Authorization header is present", async () => {
    await expectApiError(requireApiKey(reqWith()), "unauthorized", 401);
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("401s on a token that doesn't look like a Fgito WACRM key", async () => {
    await expectApiError(
      requireApiKey(reqWith("Bearer some-invite-token")),
      "unauthorized",
      401,
    );
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("401s when the key is unknown / revoked / expired (store returns null)", async () => {
    findActiveKeyByHash.mockResolvedValue(null);
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`)),
      "unauthorized",
      401,
    );
  });

  it("returns a context for a valid key with no scope required", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    const ctx = await requireApiKey(reqWith(`Bearer ${KEY}`));
    expect(ctx.authType).toBe("api_key");
    expect(ctx.accountId).toBe("acct-1");
    expect(ctx.keyId).toBe("key-1");
    expect(ctx.scopes).toEqual(["messages:send"]);
    expect(touchLastUsed).toHaveBeenCalledWith("key-1", "acct-1");
  });

  it("accepts a bare key without the 'Bearer ' prefix", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    const ctx = await requireApiKey(reqWith(KEY));
    expect(ctx.accountId).toBe("acct-1");
  });

  it("accepts the Bearer scheme in any letter case", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      const ctx = await requireApiKey(reqWith(`${scheme} ${KEY}`));
      expect(ctx.accountId).toBe("acct-1");
    }
    expect(findActiveKeyByHash).toHaveBeenCalledTimes(3);
  });

  it("propagates a store outage instead of reporting an invalid key", async () => {
    findActiveKeyByHash.mockRejectedValue(
      new ApiError("unavailable", "API key verification is temporarily unavailable", 503),
    );
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`)),
      "unavailable",
      503,
    );
  });

  it("403s when the key lacks the required scope", async () => {
    findActiveKeyByHash.mockResolvedValue(row({ scopes: ["contacts:read"] }));
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`), "messages:send"),
      "forbidden",
      403,
    );
  });

  it("passes when the key has the required scope", async () => {
    findActiveKeyByHash.mockResolvedValue(row({ scopes: ["messages:send"] }));
    const ctx = await requireApiKey(reqWith(`Bearer ${KEY}`), "messages:send");
    expect(ctx.accountId).toBe("acct-1");
  });

  it("429s once the per-key budget is exhausted", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    // Burn the whole window.
    for (let i = 0; i < RATE_LIMITS.publicApi.limit; i++) {
      await requireApiKey(reqWith(`Bearer ${KEY}`));
    }
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`)),
      "rate_limited",
      429,
    );
  });
});

describe('requireApiKey and the account status', () => {
  const send = (method: string) =>
    new Request('https://crm.example.com/api/v1/x', {
      method,
      headers: { authorization: `Bearer ${KEY}` },
    });

  const keyFor = (status: string | null, scopes: string[] = [...API_SCOPES]) =>
    findActiveKeyByHash.mockResolvedValue(
      row({ account_status: status as ApiKeyRow['account_status'], scopes }),
    );

  it('refuses a suspended account on a POST and allows it on a GET', async () => {
    keyFor('suspended');
    await expectApiError(
      requireApiKey(send('POST'), 'contacts:write'),
      'account_suspended',
      403,
    );
    expect(touchLastUsed).not.toHaveBeenCalled();
    await expect(
      requireApiKey(send('GET'), 'contacts:read'),
    ).resolves.toMatchObject({ accountId: 'acct-1' });
  });

  it('refuses a suspended account every writing scope, on any method', async () => {
    keyFor('suspended');
    for (const scope of [
      'messages:send',
      'contacts:write',
      'broadcasts:send',
      'webhooks:manage',
    ] as const) {
      await expectApiError(
        requireApiKey(send('GET'), scope),
        'account_suspended',
        403,
      );
    }
  });

  it('refuses a suspended account on a writing method, whatever the scope', async () => {
    keyFor('suspended');
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expectApiError(
        requireApiKey(send(method), 'contacts:read'),
        'account_suspended',
        403,
      );
      await expectApiError(
        requireApiKey(send(method)),
        'account_suspended',
        403,
      );
    }
  });

  it('allows a suspended account the read scopes and no scope on a GET', async () => {
    keyFor('suspended');
    for (const scope of [
      'messages:read',
      'contacts:read',
      'conversations:read',
      undefined,
    ] as const) {
      await expect(requireApiKey(send('GET'), scope)).resolves.toBeTruthy();
    }
  });

  it('refuses a cancelled account everything', async () => {
    keyFor('cancelled');
    await expectApiError(requireApiKey(send('GET')), 'account_cancelled', 403);
    await expectApiError(
      requireApiKey(send('GET'), 'contacts:read'),
      'account_cancelled',
      403,
    );
  });

  it('refuses a pending account a write with account_pending', async () => {
    keyFor('pending');
    await expectApiError(
      requireApiKey(send('POST'), 'messages:send'),
      'account_pending',
      403,
    );
  });

  it('refuses a key whose account status is missing or unknown', async () => {
    for (const status of [null, 'bogus']) {
      keyFor(status);
      await expectApiError(
        requireApiKey(send('GET')),
        'account_suspended',
        403,
      );
    }
  });

  it('checks the scope before the status', async () => {
    keyFor('suspended', ['contacts:read']);
    await expectApiError(
      requireApiKey(send('POST'), 'messages:send'),
      'forbidden',
      403,
    );
  });
});

describe('requireApiKey and the plan', () => {
  const send = (method: string) =>
    new Request('https://crm.example.com/api/v1/x', {
      method,
      headers: { authorization: `Bearer ${KEY}` },
    });

  beforeEach(() => {
    findActiveKeyByHash.mockResolvedValue(row());
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('refuses every method on a plan without API access', async () => {
    rpc.mockResolvedValue({ data: false, error: null });
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      await expectApiError(requireApiKey(send(method)), 'plan_feature_api', 403);
    }
    await expectApiError(
      requireApiKey(send('DELETE'), undefined, { allowNotWritable: true }),
      'plan_feature_api',
      403,
    );
    expect(touchLastUsed).not.toHaveBeenCalled();
  });

  it("allows the key when the database grants its account access", async () => {
    await expect(requireApiKey(send('GET'))).resolves.toMatchObject({
      accountId: 'acct-1',
    });
    expect(rpc).toHaveBeenCalledWith('account_has_api_access', {
      p_account_id: 'acct-1',
    });
  });

  it.each([
    ['answers an error', () => rpc.mockResolvedValue({ data: null, error: { code: '57014' } })],
    ['answers an error beside true', () => rpc.mockResolvedValue({ data: true, error: { code: '57014' } })],
    ['answers nothing', () => rpc.mockResolvedValue({ data: null, error: null })],
    ['throws', () => rpc.mockRejectedValue(new Error('offline'))],
  ])('refuses when the check %s', async (_name, arrange) => {
    arrange();
    await expectApiError(requireApiKey(send('GET')), 'plan_feature_api', 403);
    expect(touchLastUsed).not.toHaveBeenCalled();
  });
});
