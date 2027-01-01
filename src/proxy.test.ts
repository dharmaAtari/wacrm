import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import {
  getRewrittenUrl,
  unstable_doesMiddlewareMatch,
} from "next/experimental/testing/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the proxy returns — including redirects.
let mockUser: { id: string } | null = null;
// What is_platform_admin() answers for the session in `mockUser`.
let mockAdminRpc: { data: unknown; error: { message: string } | null };
const rpc = vi.fn<(fn: string) => Promise<typeof mockAdminRpc>>(
  async () => mockAdminRpc,
);
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    rpc,
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getUser(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getUser: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
    },
  }),
}));

// Imported after the mock is registered.
const { proxy, config } = await import("./proxy");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  mockUser = null;
  mockAdminRpc = { data: false, error: null };
  refreshedCookies = [];
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true },
};

describe("proxy — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await proxy(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });
});

describe("proxy — every dashboard route requires a session", () => {
  // Read the route group rather than hard-coding a list, so a new page added
  // under src/app/(dashboard)/ fails here until it is added to
  // protectedPaths. /flows, /agents and /notifications were missed that way
  // and rendered a broken page to signed-out visitors instead of redirecting.
  const dashboardRoutes = readdirSync(join(__dirname, "app", "(dashboard)"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard route group", () => {
    expect(dashboardRoutes).toContain("/dashboard");
  });

  it.each(dashboardRoutes)("redirects a signed-out visitor from %s to /login", async (route) => {
    mockUser = null;

    const res = await proxy(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});

describe("proxy — account status pages", () => {
  // Read from the app directory, so a new status page cannot be left open.
  const statusPages = readdirSync(join(__dirname, "app", "account"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/account/${entry.name}`);

  it("finds the pending and cancelled pages", () => {
    expect(statusPages.sort()).toEqual(["/account/cancelled", "/account/pending"]);
  });

  it.each(statusPages)("redirects a signed-out visitor from %s to /login", async (route) => {
    const res = await proxy(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });

  it.each([...statusPages, "/join/abc123"])(
    "lets a signed-in user open %s",
    async (route) => {
      mockUser = { id: "user-1" };

      const res = await proxy(new NextRequest(`https://app.test${route}`));

      expect(res.headers.get("location")).toBeNull();
    },
  );

  it("leaves an invite link open to a signed-out visitor", async () => {
    const res = await proxy(new NextRequest("https://app.test/join/abc123"));

    expect(res.headers.get("location")).toBeNull();
  });
});

// A rewrite to a private folder name, which the app router can never serve, so
// the caller gets the framework's own 404.
function expectHidden(res: Response) {
  expect(getRewrittenUrl(res as never)).toBe("https://app.test/_no-such-page");
}

function expectPassThrough(res: Response) {
  expect(getRewrittenUrl(res as never)).toBeNull();
  expect(res.headers.get("location")).toBeNull();
  expect(res.status).toBe(200);
}

const call = (path: string) => proxy(new NextRequest(`https://app.test${path}`));

const ADMIN_PATHS = [
  "/admin",
  "/admin/organizations",
  "/admin/x.png",
  "/api/admin",
  "/api/admin/organizations",
  "/api/admin/x.svg",
];

describe("proxy — platform admin surface", () => {
  it.each(ADMIN_PATHS)("hides %s from a signed-out visitor", async (path) => {
    // Even a database that would say yes is not asked without a session.
    mockAdminRpc = { data: true, error: null };

    expectHidden(await call(path));
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(ADMIN_PATHS)("hides %s from a signed-in non-admin", async (path) => {
    mockUser = { id: "user-1" };

    expectHidden(await call(path));
    expect(rpc).toHaveBeenCalledWith("is_platform_admin");
  });

  it.each(ADMIN_PATHS)("lets a platform admin through to %s", async (path) => {
    mockUser = { id: "admin-1" };
    mockAdminRpc = { data: true, error: null };

    expectPassThrough(await call(path));
  });

  it.each([
    ["an error", { data: null, error: { message: "boom" } }],
    ["an error beside a true", { data: true, error: { message: "boom" } }],
    ["no answer", { data: null, error: null }],
    ["a non-boolean answer", { data: "true", error: null }],
  ])("refuses when the check returns %s", async (_name, answer) => {
    mockUser = { id: "admin-1" };
    mockAdminRpc = answer;

    expectHidden(await call("/admin"));
  });

  it("keeps the rotated token on the 404", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await call("/admin");

    expectHidden(res);
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it.each(["/administrator", "/api/administrators", "/api/internals"])(
    "leaves %s alone",
    async (path) => {
      mockUser = { id: "user-1" };

      expectPassThrough(await call(path));
      expect(rpc).not.toHaveBeenCalled();
    },
  );
});

describe("proxy — internal routes", () => {
  it.each([undefined, "", "web", "WORKER", "worker "])(
    "hides /api/internal/tick when APP_ROLE is %j",
    async (role) => {
      vi.stubEnv("APP_ROLE", role);
      mockUser = { id: "admin-1" };
      mockAdminRpc = { data: true, error: null };

      expectHidden(await call("/api/internal/tick"));
      expectHidden(await call("/api/internal"));
    },
  );

  it("passes /api/internal/tick on the worker", async () => {
    vi.stubEnv("APP_ROLE", "worker");

    expectPassThrough(await call("/api/internal/tick"));
  });
});

describe("proxy — matcher", () => {
  const matches = (url: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });

  it.each([
    ...ADMIN_PATHS,
    "/admin/a/b.jpeg",
    "/api/internal/tick.webp",
    "/dashboard",
    "/api/whatsapp/send",
    "/login",
  ])("runs on %s", (path) => {
    expect(matches(path)).toBe(true);
  });

  it.each(["/logo.png", "/favicon.ico", "/_next/static/chunk.js", "/_next/image"])(
    "still skips %s",
    (path) => {
      expect(matches(path)).toBe(false);
    },
  );
});
