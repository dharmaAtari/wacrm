import { UserFacingError } from "@/lib/errors";
import { afterEach, describe, expect, it, vi } from "vitest";

import { usageBody } from "@/lib/account-state/usage.test-helper";
import {
  buildMediaPath,
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from "./upload-media";

const h = vi.hoisted(() => ({ uploadError: null as { message: string } | null }));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1" } }, error: null }) },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { account_id: "acc-1" }, error: null }),
        }),
      }),
    }),
    storage: { from: () => ({ upload: async () => ({ error: h.uploadError }) }) },
  }),
}));

const ACCOUNT = "11111111-2222-3333-4444-555555555555";

describe("buildMediaPath", () => {
  it("namespaces under account-<id> so RLS write policies match", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-photo.png`);
    expect(path.split("/")[0]).toBe(`account-${ACCOUNT}`);
  });

  it("lower-cases the extension and sanitizes the basename", () => {
    const path = buildMediaPath(ACCOUNT, "My Invoice (final).PDF", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-My_Invoice_final_.pdf`);
  });

  it("caps the basename at 40 chars", () => {
    const long = "a".repeat(100) + ".png";
    const path = buildMediaPath(ACCOUNT, long, 1700000000000);
    const base = path.split("/")[1].replace("1700000000000-", "").replace(".png", "");
    expect(base.length).toBe(40);
  });

  it("falls back to 'file' / 'bin' for a nameless input", () => {
    const path = buildMediaPath(ACCOUNT, "", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-file.bin`);
  });

  it("defaults the extension to bin when there is none", () => {
    const path = buildMediaPath(ACCOUNT, "README", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-README.bin`);
  });

  it("omits the timestamp when passed null, for callers needing a stable path", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", null);
    expect(path).toBe(`account-${ACCOUNT}/photo.png`);
  });

  it("nests a subfolder below account-<id>, leaving the RLS segment first", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", null, "inbound");
    expect(path).toBe(`account-${ACCOUNT}/inbound/photo.png`);
    expect(path.split("/")[0]).toBe(`account-${ACCOUNT}`);
  });
});

describe("MEDIA_MAX_BYTES_BY_KIND", () => {
  it("caps images at Meta's tighter 5 MB limit", () => {
    expect(MEDIA_MAX_BYTES_BY_KIND.image).toBe(5 * 1024 * 1024);
  });

  it("caps video/audio/document at the 16 MB bucket limit", () => {
    expect(MEDIA_MAX_BYTES_BY_KIND.video).toBe(16 * 1024 * 1024);
    expect(MEDIA_MAX_BYTES_BY_KIND.audio).toBe(16 * 1024 * 1024);
    expect(MEDIA_MAX_BYTES_BY_KIND.document).toBe(16 * 1024 * 1024);
  });
});

describe("uploadAccountMedia on a refused upload", () => {
  const file = new File(["x"], "photo.png", { type: "image/png" });
  const rls = "new row violates row-level security policy";

  const refuse = (message: string, used: number) => {
    h.uploadError = { message };
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify(usageBody({ storage_bytes: { used, limit: 1024 * 1048576 } })),
      ),
    );
  };

  afterEach(() => vi.unstubAllGlobals());

  it("names the storage limit when the account is full", async () => {
    refuse(rls, 1024 * 1048576);

    await expect(uploadAccountMedia("chat-media", file)).rejects.toThrow(
      "The plan's storage limit of 1,024 MB is reached.",
    );
  });

  it("says the upload was refused when there is room, without the policy text", async () => {
    refuse(rls, 5);

    await expect(uploadAccountMedia("chat-media", file)).rejects.toThrow(
      /^The upload was refused\.$/,
    );
  });

  it.each([500, 429])("says the same when usage answers %i", async (status) => {
    h.uploadError = { message: rls };
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));

    await expect(uploadAccountMedia("chat-media", file)).rejects.toThrow(
      /^The upload was refused\.$/,
    );
  });

  it("does not show the text of any other storage error", async () => {
    refuse("duplicate key value violates constraint objects_pkey", 5);

    await expect(uploadAccountMedia("chat-media", file)).rejects.toThrow(
      /^The file could not be uploaded\.$/,
    );
  });

  it("marks its message as written for the user", async () => {
    refuse("duplicate key", 5);

    await expect(uploadAccountMedia("chat-media", file)).rejects.toBeInstanceOf(
      UserFacingError,
    );
  });
});
