import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadContactPanel } from "./contact-panel";

/** Every query on `table` resolves to `results[table]`. */
function fakeDb(results: Record<string, { data?: unknown; error?: unknown }>) {
  return {
    from(table: string) {
      const result = { data: [], error: null, ...results[table] };
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        single: () => query,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
      };
      return query;
    },
  } as unknown as SupabaseClient;
}

describe("loadContactPanel", () => {
  it("returns deals, notes, assigned tags and all tags", async () => {
    const db = fakeDb({
      deals: { data: [{ id: "d" }] },
      contact_notes: { data: [{ id: "n" }] },
      contact_tags: { data: [{ id: "ct", tags: { id: "t" } }, { id: "x", tags: null }] },
      tags: { data: [{ id: "t" }] },
      contacts: { data: { opted_out_at: "2027-01-02T10:00:00Z" } },
    });
    expect(await loadContactPanel(db, "c")).toEqual({
      deals: [{ id: "d" }],
      notes: [{ id: "n" }],
      tags: [{ id: "t", contact_tag_id: "ct" }],
      allTags: [{ id: "t" }],
      optedOutAt: "2027-01-02T10:00:00Z",
    });
  });

  it.each(["deals", "contact_notes", "contact_tags", "tags", "contacts"])(
    "reports a failure, not an empty panel, when %s fails",
    async (table) => {
      const db = fakeDb({ [table]: { data: null, error: { message: "nope" } } });
      expect(await loadContactPanel(db, "c")).toBeNull();
    },
  );

  it("reports a thrown request as a failure", async () => {
    const db = {
      from: () => {
        throw new Error("offline");
      },
    } as unknown as SupabaseClient;
    expect(await loadContactPanel(db, "c")).toBeNull();
  });
});
