import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { markContactOptedOut } from "./opt-out-mark";

function fakeDb(result: { data: unknown; error: unknown }) {
  const calls: { table?: string; patch?: Record<string, unknown>; eq?: unknown[] } = {};
  const query = {
    update: (patch: Record<string, unknown>) => {
      calls.patch = patch;
      return query;
    },
    eq: (...args: unknown[]) => {
      calls.eq = args;
      return query;
    },
    select: () => query,
    single: async () => result,
  };
  const db = {
    from(table: string) {
      calls.table = table;
      return query;
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

describe("markContactOptedOut", () => {
  it("writes opted_out_at on that contact and returns the database's time", async () => {
    const { db, calls } = fakeDb({
      data: { opted_out_at: "2027-01-02T10:00:00Z" },
      error: null,
    });

    expect(await markContactOptedOut(db, "c1")).toBe("2027-01-02T10:00:00Z");
    expect(calls.table).toBe("contacts");
    expect(calls.eq).toEqual(["id", "c1"]);
    // The source and the real time are the database's to set (migration 087).
    expect(Object.keys(calls.patch!)).toEqual(["opted_out_at"]);
    expect(Date.parse(calls.patch!.opted_out_at as string)).not.toBeNaN();
  });

  it.each([
    ["the write fails", { data: null, error: { code: "42501" } }],
    ["no row was changed", { data: null, error: null }],
    ["the row comes back without a time", { data: { opted_out_at: null }, error: null }],
  ])("reports nothing saved when %s", async (_name, result) => {
    expect(await markContactOptedOut(fakeDb(result).db, "c1")).toBeNull();
  });

  it("reports nothing saved when the request throws", async () => {
    const db = {
      from: () => {
        throw new Error("offline");
      },
    } as unknown as SupabaseClient;
    expect(await markContactOptedOut(db, "c1")).toBeNull();
  });
});
