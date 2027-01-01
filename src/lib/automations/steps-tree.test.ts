import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  existingIds: [] as string[],
  failWith: null as string | null,
  calls: [] as { type: string; payload?: unknown; filters: [string, string, unknown][] }[],
}));

vi.mock("./admin-client", () => {
  function builder() {
    const op = { type: "select", payload: undefined as unknown, filters: [] as [string, string, unknown][] };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: unknown) => ((op.type = "insert"), (op.payload = p), b),
      upsert: (p: unknown) => ((op.type = "upsert"), (op.payload = p), b),
      delete: () => ((op.type = "delete"), b),
      eq: (k: string, v: unknown) => (op.filters.push(["eq", k, v]), b),
      in: (k: string, v: unknown) => (op.filters.push(["in", k, v]), b),
      then: (onF: (v: unknown) => unknown) => {
        h.calls.push(op);
        // An `in` filter narrows what a select finds, as in the database.
        const wanted = op.filters.find((f) => f[0] === "in")?.[2] as string[] | undefined;
        const data =
          op.type === "select"
            ? h.existingIds
                .filter((id) => !wanted || wanted.includes(id))
                .map((id) => ({ id, automation_id: "auto1" }))
            : null;
        const error = h.failWith ? { message: h.failWith } : null;
        return Promise.resolve({ data, error }).then(onF);
      },
    };
    return b;
  }
  return { supabaseAdmin: () => ({ from: () => builder() }) };
});

import { flattenSteps, insertSteps, loadStepsTree, replaceSteps, stepIdsTakenElsewhere } from "./steps-tree";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const FRESH = "44444444-4444-4444-8444-444444444444";

beforeEach(() => {
  h.existingIds = [];
  h.failWith = null;
  h.calls = [];
});

const writes = () => h.calls.filter((c) => c.type !== "select");
const rowsOf = (type: string) =>
  (writes().find((c) => c.type === type)?.payload ?? []) as { id: string; parent_step_id: string | null; position: number }[];

describe("replaceSteps", () => {
  it("keeps the ids of steps that survive a save", async () => {
    h.existingIds = [A, B, C];

    const err = await replaceSteps("auto1", [
      { id: A, step_type: "send_message", step_config: { text: "hi" } },
      {
        id: B,
        step_type: "condition",
        step_config: {},
        branches: { yes: [{ id: FRESH, step_type: "wait", step_config: {} }], no: [] },
      },
    ]);

    expect(err).toBeNull();
    expect(writes().map((c) => c.type)).toEqual(["insert", "upsert", "delete"]);
    expect(rowsOf("insert").map((r) => r.id)).toEqual([FRESH]);
    expect(rowsOf("insert")[0].parent_step_id).toBe(B);
    expect(rowsOf("upsert").map((r) => r.id)).toEqual([A, B]);
    const del = writes().find((c) => c.type === "delete")!;
    expect(del.filters).toContainEqual(["eq", "automation_id", "auto1"]);
    expect(del.filters).toContainEqual(["in", "id", [C]]);
  });

  it("skips the delete when nothing was removed", async () => {
    h.existingIds = [A];

    await replaceSteps("auto1", [{ id: A, step_type: "send_message", step_config: {} }]);

    expect(writes().map((c) => c.type)).toEqual(["upsert"]);
  });

  it("deletes every step when the builder sends none", async () => {
    h.existingIds = [A, B];

    await replaceSteps("auto1", []);

    expect(writes().map((c) => c.type)).toEqual(["delete"]);
  });
});

describe("flattenSteps", () => {
  it("replaces malformed and duplicate ids with fresh ones", () => {
    const rows = flattenSteps("auto1", [
      { id: A, step_type: "send_message", step_config: {} },
      { id: A, step_type: "send_message", step_config: {} },
      { id: "not-a-uuid", step_type: "send_message", step_config: {} },
    ]);

    expect(rows[0].id).toBe(A);
    expect(rows[1].id).not.toBe(A);
    expect(rows[2].id).not.toBe("not-a-uuid");
    expect(rows.map((r) => r.position)).toEqual([0, 1, 2]);
  });
});

describe("stepIdsTakenElsewhere", () => {
  const steps = [
    {
      step_type: "condition",
      step_config: {},
      branches: { yes: [{ id: A, step_type: "send_message", step_config: {} }] },
    },
  ];

  it("finds a nested step id that belongs to another automation", async () => {
    h.existingIds = [A];

    expect(await stepIdsTakenElsewhere(steps, "auto2")).toBe(true);
    expect(await stepIdsTakenElsewhere(steps, null)).toBe(true);
  });

  it("accepts the automation's own step ids and unused ones", async () => {
    h.existingIds = [A];
    expect(await stepIdsTakenElsewhere(steps, "auto1")).toBe(false);

    h.existingIds = [];
    expect(await stepIdsTakenElsewhere(steps, null)).toBe(false);
    expect(writes()).toEqual([]);
  });
});

describe("a database failure", () => {
  it("is not named in what the callers get back", async () => {
    h.failWith = "relation secret_table does not exist";
    const step = [{ step_type: "send_message", step_config: {} }];

    const failures = [
      await insertSteps("auto1", step),
      await replaceSteps("auto1", step),
      await loadStepsTree("auto1").catch((err: Error) => err.message),
      await stepIdsTakenElsewhere([{ id: A, ...step[0] }], null).catch(
        (err: Error) => err.message,
      ),
    ];

    for (const failure of failures) {
      expect(failure).toEqual(expect.any(String));
      expect(failure).not.toContain("secret_table");
    }
  });
});

describe("stepIdsTakenElsewhere with many steps", () => {
  const stepId = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
  const queried = () =>
    h.calls.map((c) => (c.filters.find((f) => f[0] === "in")?.[2] as string[]).length);

  it("asks nothing when the caller supplies no id", async () => {
    const steps = Array.from({ length: 300 }, () => ({
      step_type: "send_message",
      step_config: {},
    }));

    expect(await stepIdsTakenElsewhere(steps, null)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("asks in batches, and finds one taken in the last of them", async () => {
    const steps = Array.from({ length: 250 }, (_, n) => ({
      id: stepId(n),
      step_type: "send_message",
      step_config: {},
    }));
    h.existingIds = [stepId(249)];

    expect(await stepIdsTakenElsewhere(steps, "auto2")).toBe(true);
    expect(queried()).toEqual([100, 100, 50]);
  });
});

describe("replaceSteps with many removed steps", () => {
  it("deletes them in batches of 100", async () => {
    h.existingIds = Array.from({ length: 250 }, (_, i) => `old-${i}`);

    expect(await replaceSteps("auto1", [])).toBeNull();

    const deleted = writes()
      .filter((c) => c.type === "delete")
      .map((c) => c.filters.find((f) => f[0] === "in")?.[2] as string[]);
    expect(deleted.map((ids) => ids.length)).toEqual([100, 100, 50]);
    expect(deleted.flat()).toEqual(h.existingIds);
  });
});
