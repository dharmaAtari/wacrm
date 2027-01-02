import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/webhooks/pinned-fetch", () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
  isBlockedDestinationError: () => false,
}));

// Shared mock state for the service-role client. Lives in a hoisted block
// so the vi.mock factory below can close over it.
const h = vi.hoisted(() => ({
  state: {
    owned: null as { id: string } | null,
    /** Status of every account but those listed in statusByAccount. */
    accountStatus: "active",
    statusByAccount: {} as Record<string, string>,
    accountLoadFails: false,
    /** What `account_has_api_access` answers, or the error it throws. */
    apiAccess: { data: true, error: null } as
      | { data: unknown; error: unknown }
      | Error,
    apiAccessCalls: [] as unknown[],
    ownedCustomField: null as { id: string } | null,
    /** Row the account-scoped `conversations` lookup resolves. */
    ownedConversation: null as { id: string } | null,
    automations: [] as Record<string, unknown>[],
    steps: [] as Record<string, unknown>[],
    fromCalls: [] as string[],
    updateCalls: [] as { table: string; filters: [string, string, unknown][] }[],
    upsertCalls: [] as { table: string; payload: unknown }[],
    logInserts: [] as Record<string, unknown>[],
    logUpdates: [] as Record<string, unknown>[],
    // automation_pending_executions rows, mutated in place by updates.
    pending: [] as Record<string, unknown>[],
    pendingUpdateError: null as { message: string } | null,
    pendingInsertError: null as { message: string } | null,
    pendingInsertErrorsOnce: [] as { message: string; code?: string }[],
    /** Fails every query of one kind: "<table>:<type>" or "<table>:<columns>". */
    failOn: null as string | null,
    /** Fails the update of this one pending row. */
    failUpdateOfPending: null as string | null,
    /** Fails this many updates that would set this status on a pending row. */
    failStatusWrite: null as { status: string; times: number } | null,
    /** Runs after a contact is written, to change the world between steps. */
    onContactUpdate: null as (() => void) | null,
    /** Filters of every update of a run or its log. */
    rowUpdates: [] as { table: string; filters: [string, string, unknown][] }[],
  },
}));

vi.mock("./admin-client", () => {
  const { state } = h;

  type Filter = [string, string, unknown];

  // Applies the recorded filters to an in-memory row, so scoped reads
  // (branch children, a contact's parked run) behave like the real query.
  function matches(row: Record<string, unknown>, filters: Filter[]) {
    return filters.every(([op, k, v]) => {
      const cell = row[k] ?? null;
      if (op === "eq") return cell === v;
      if (op === "is") return cell === v;
      if (op === "in") return (v as unknown[]).includes(cell);
      if (op === "gte") return (cell as number | string) >= (v as number | string);
      if (op === "gt") return (cell as number | string) > (v as number | string);
      if (op === "lte") return (cell as number | string) <= (v as number | string);
      if (op === "lt") return cell !== null && (cell as number | string) < (v as number | string);
      return true;
    });
  }

  function resolve(ops: {
    table: string;
    type: string;
    payload?: unknown;
    filters: Filter[];
    single: boolean;
    columns?: string;
    newestFirst?: string;
  }) {
    const { table, type } = ops;
    if (type === "update" && (table === "automation_logs" || table === "automation_pending_executions")) {
      state.rowUpdates.push({ table, filters: ops.filters });
    }
    if (state.failOn === `${table}:${type}` || state.failOn === `${table}:${ops.columns}`) {
      return { data: null, error: { code: "XX001", message: "secret row text" } };
    }
    const one = <T,>(rows: T[]) => (ops.single ? rows[0] ?? null : rows);
    if (table === "accounts") {
      if (state.accountLoadFails) return { data: null, error: { code: "XX000" } };
      const ids = ops.filters.flatMap(([, , v]) => (Array.isArray(v) ? v : [v])) as string[];
      return {
        data: one(ids.map((id) => ({ id, status: state.statusByAccount[id] ?? state.accountStatus }))),
        error: null,
      };
    }
    if (table === "automation_pending_executions") {
      if (type === "insert" && state.pendingInsertError) {
        return { data: null, error: state.pendingInsertError };
      }
      if (type === "insert" && state.pendingInsertErrorsOnce.length > 0) {
        return { data: null, error: state.pendingInsertErrorsOnce.shift() };
      }
      // uq_automation_pending_wait_per_contact_step (migration 065): one
      // pending row per key. NULLs never collide, and a statement that
      // breaks it changes nothing.
      const collides = (rows: Record<string, unknown>[]) => {
        const keys = rows
          .filter((r) => r.status === "pending")
          .filter((r) => r.automation_id && r.contact_id && r.parked_step_id)
          .map((r) => `${r.automation_id}|${r.contact_id}|${r.parked_step_id}`);
        return new Set(keys).size !== keys.length;
      };
      const duplicate = { data: null, error: { code: "23505", message: "duplicate key" } };
      if (type === "insert") {
        if (collides([...state.pending, ops.payload as Record<string, unknown>])) return duplicate;
        const row = {
          id: `p${state.pending.length + 1}`,
          created_at: new Date(Date.now() + state.pending.length).toISOString(),
          ...(ops.payload as Record<string, unknown>),
        };
        state.pending.push(row);
        return { data: row, error: null };
      }
      if (type === "update" && state.pendingUpdateError) {
        return { data: null, error: state.pendingUpdateError };
      }
      const hit = state.pending.filter((r) => matches(r, ops.filters));
      if (ops.newestFirst) {
        const k = ops.newestFirst;
        hit.sort((a, b) => String(b[k]).localeCompare(String(a[k])));
      }
      if (type === "update") {
        const failing = state.failStatusWrite;
        if (failing && failing.times > 0 && (ops.payload as { status?: string }).status === failing.status) {
          failing.times--;
          return { data: null, error: { code: "XX002", message: "secret row text" } };
        }
        if (hit.some((r) => r.id === state.failUpdateOfPending)) {
          return { data: null, error: { code: "XX002", message: "secret row text" } };
        }
        const after = state.pending.map((r) =>
          hit.includes(r) ? { ...r, ...(ops.payload as Record<string, unknown>) } : r,
        );
        if (collides(after)) return duplicate;
        hit.forEach((r) => Object.assign(r, ops.payload as Record<string, unknown>));
      }
      return { data: one(hit), error: null };
    }
    if (table === "contacts") {
      if (type === "update") {
        state.updateCalls.push({ table, filters: ops.filters });
        state.onContactUpdate?.();
        return { data: null, error: null };
      }
      // ownership guard / condition read
      return { data: state.owned, error: null };
    }
    if (table === "conversations") {
      return { data: state.ownedConversation, error: null };
    }
    if (table === "custom_fields") {
      // account-scoped ownership lookup for a custom field definition
      return { data: state.ownedCustomField, error: null };
    }
    if (table === "contact_custom_values") {
      if (type === "upsert") {
        state.upsertCalls.push({ table, payload: ops.payload });
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    if (table === "automations") {
      // The dispatch list query (no id filter) keeps returning every row,
      // as it always has; a by-id lookup (resume) gets the matching row.
      const byId = ops.filters.some(([, k]) => k === "id");
      if (!byId) return { data: state.automations, error: null };
      return { data: one(state.automations.filter((r) => matches(r, ops.filters))), error: null };
    }
    if (table === "automation_logs") {
      if (type === "insert") {
        state.logInserts.push(ops.payload as Record<string, unknown>);
        return { data: { id: `log${state.logInserts.length}` }, error: null };
      }
      if (type === "update") {
        state.logUpdates.push(ops.payload as Record<string, unknown>);
        return { data: null, error: null };
      }
      return { data: { steps_executed: [], status: "success" }, error: null };
    }
    if (table === "automation_steps") {
      const rows = state.steps
        .filter((r) => matches(r, ops.filters))
        .sort((a, b) => (a.position as number) - (b.position as number));
      return { data: one(rows), error: null };
    }
    return { data: null, error: null };
  }

  function builder(table: string) {
    const ops = {
      table,
      type: "select",
      payload: undefined as unknown,
      filters: [] as [string, string, unknown][],
      single: false,
      columns: undefined as string | undefined,
      newestFirst: undefined as string | undefined,
    };
    const b: Record<string, unknown> = {
      select: (c?: string) => ((ops.columns = c), b),
      insert: (p: unknown) => ((ops.type = "insert"), (ops.payload = p), b),
      update: (p: unknown) => ((ops.type = "update"), (ops.payload = p), b),
      delete: () => ((ops.type = "delete"), b),
      upsert: (p: unknown) => ((ops.type = "upsert"), (ops.payload = p), b),
      eq: (k: string, v: unknown) => (ops.filters.push(["eq", k, v]), b),
      is: (k: string, v: unknown) => (ops.filters.push(["is", k, v]), b),
      in: (k: string, v: unknown) => (ops.filters.push(["in", k, v]), b),
      gte: (k: string, v: unknown) => (ops.filters.push(["gte", k, v]), b),
      gt: (k: string, v: unknown) => (ops.filters.push(["gt", k, v]), b),
      lte: (k: string, v: unknown) => (ops.filters.push(["lte", k, v]), b),
      lt: (k: string, v: unknown) => (ops.filters.push(["lt", k, v]), b),
      order: (k: string, o?: { ascending?: boolean }) => (
        (ops.newestFirst = o?.ascending === false ? k : undefined), b
      ),
      limit: () => b,
      single: () => ((ops.single = true), Promise.resolve(resolve(ops))),
      maybeSingle: () => ((ops.single = true), Promise.resolve(resolve(ops))),
      then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(resolve(ops)).then(onF, onR),
    };
    return b;
  }

  return {
    supabaseAdmin: () => ({
      from: (t: string) => {
        state.fromCalls.push(t);
        return builder(t);
      },
      rpc: (name: string, args: unknown) => {
        if (name !== "account_has_api_access") {
          return Promise.resolve({ error: null });
        }
        state.apiAccessCalls.push(args);
        return state.apiAccess instanceof Error
          ? Promise.reject(state.apiAccess)
          : Promise.resolve(state.apiAccess);
      },
    }),
  };
});

vi.mock("./meta-send", () => ({
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
  engineSendTemplate: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
  engineSendInteractive: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
}));

import {
  STALLED_CLAIM_MS,
  claimPendingExecution,
  expireAwaitingReplies,
  requeueStalledExecutions,
  resumeAwaitingReply,
  resumePendingExecution,
  runAutomationsForTrigger,
  triggerMatches,
} from "./engine";
import { engineSendInteractive, engineSendTemplate, engineSendText } from "./meta-send";
import en from "../../../messages/en.json";
import { MetaApiError } from "@/lib/whatsapp/meta-api";
import { SendRefusedError } from "@/lib/sending/gate";
import type { Automation, KeywordMatchTriggerConfig } from "@/types";

const ACCOUNT = "acct-1";

beforeEach(() => {
  h.state.owned = null;
  h.state.accountStatus = "active";
  h.state.statusByAccount = {};
  h.state.accountLoadFails = false;
  h.state.apiAccess = { data: true, error: null };
  h.state.apiAccessCalls = [];
  h.state.ownedCustomField = null;
  h.state.ownedConversation = null;
  h.state.automations = [];
  h.state.steps = [];
  h.state.fromCalls = [];
  h.state.updateCalls = [];
  h.state.upsertCalls = [];
  h.state.logInserts = [];
  h.state.logUpdates = [];
  h.state.pending = [];
  h.state.pendingUpdateError = null;
  h.state.pendingInsertError = null;
  h.state.pendingInsertErrorsOnce = [];
  h.state.failOn = null;
  h.state.failUpdateOfPending = null;
  h.state.failStatusWrite = null;
  h.state.onContactUpdate = null;
  h.state.rowUpdates = [];
  vi.clearAllMocks();
});

describe("runAutomationsForTrigger — tenant isolation", () => {
  it("refuses to dispatch when the contact is not in the account (GHSA-63cv-2c49-m5v3)", async () => {
    // Ownership lookup returns nothing — the contact belongs to another tenant.
    h.state.owned = null;
    // If the guard failed, this automation would run an update_contact_field step.
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "victim-contact-uuid",
      context: { message_text: "manual trigger" },
    });

    // Bailed at the guard: never fetched automations, never wrote a contact.
    expect(h.state.fromCalls).toContain("contacts");
    expect(h.state.fromCalls).not.toContain("automations");
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it("proceeds past the guard when the contact belongs to the account", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = []; // no matching automations; just prove we got past the guard

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.fromCalls).toContain("automations");
  });

  it("refuses a caller-supplied conversation_id from another account (GHSA-m4fx-g6pr-hrw8)", async () => {
    // POST /api/automations/engine copies `body.context` verbatim into
    // the run, so this id is attacker-controlled. The contact is the
    // caller's own — only the conversation is foreign, which is exactly
    // what made this a cross-tenant message-injection primitive.
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = null; // not in this account
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "victim-conversation-uuid" },
    });

    expect(h.state.fromCalls).toContain("conversations");
    expect(h.state.fromCalls).not.toContain("automations");
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it("proceeds when the conversation belongs to the account", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv-1" };
    h.state.automations = [];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "conv-1" },
    });

    expect(h.state.fromCalls).toContain("automations");
  });

  it("scopes the update_contact_field write to the automation's account", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.updateCalls).toHaveLength(1);
    const filters = h.state.updateCalls[0].filters;
    expect(filters).toContainEqual(["eq", "id", "c1"]);
    expect(filters).toContainEqual(["eq", "account_id", ACCOUNT]);
  });
});

describe("automation_logs — status is seeded pessimistically", () => {
  it("writes the log row as 'failed' before any step runs", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // The insert happens before execution, so a run killed mid-flight must
    // not leave behind a row that claims it succeeded.
    expect(h.state.logInserts).toHaveLength(1);
    expect(h.state.logInserts[0]).toMatchObject({
      status: "failed",
      steps_executed: [],
    });
  });

  it("still promotes the log to 'success' once the steps complete", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // The seed is only a floor — the outermost scope still writes the real
    // verdict, so a completed run reports success as it always did.
    const withStatus = h.state.logUpdates.filter((u) => "status" in u);
    expect(withStatus.at(-1)).toMatchObject({ status: "success" });
  });
});

describe("update_contact_field — custom fields", () => {
  it("upserts contact_custom_values when the field is account-owned", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = { id: "cf1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:cf1", "Premium")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // No direct contacts column write for a custom field.
    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].payload).toEqual({
      contact_id: "c1",
      custom_field_id: "cf1",
      value: "Premium",
    });
  });

  it("interpolates {{ vars.* }} into the custom value", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = { id: "cf1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:cf1", "{{ vars.source }}")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { vars: { source: "WhatsApp Ad" } },
    });

    expect(h.state.upsertCalls).toHaveLength(1);
    expect(
      (h.state.upsertCalls[0].payload as { value: string }).value,
    ).toBe("WhatsApp Ad");
  });

  it("refuses to write a custom field from another account", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = null; // account-scoped lookup finds nothing
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep("custom:foreign-cf", "x")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.upsertCalls).toHaveLength(0);
    expect(h.state.updateCalls).toHaveLength(0);
  });
});

describe("send_webhook — SSRF guard (GHSA-8jqh-598v-rfxc)", () => {
  it("refuses a private / link-local destination and never calls fetch", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    // Aimed at the cloud metadata endpoint — the classic SSRF target.
    h.state.steps = [webhookStep("http://169.254.169.254/latest/meta-data/")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    // The automation matched and its steps were loaded (so we genuinely
    // reached the send_webhook case)...
    expect(h.state.fromCalls).toContain("automation_steps");
    // ...yet the guard blocked it before any outbound request left the box.
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

describe("send_webhook — plan without API access", () => {
  async function run() {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    // A public address literal: the SSRF guard passes it without a lookup.
    h.state.steps = [webhookStep("http://93.184.216.34/hook")];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });
    vi.unstubAllGlobals();
    return fetchSpy;
  }

  it("sends when the account has API access", async () => {
    const fetchSpy = await run();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(h.state.apiAccessCalls).toEqual([{ p_account_id: ACCOUNT }]);
  });

  it.each([
    ["the plan has no API access", { data: false, error: null }],
    ["the check answers an error", { data: null, error: { code: "57014" } }],
    ["the check throws", new Error("offline")],
  ])("sends nothing and fails the step when %s", async (_name, access) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.state.apiAccess = access;

    const fetchSpy = await run();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(h.state.logUpdates)).toContain(
      "send_webhook: your plan does not include API access",
    );
  });
});

function webhookStep(url: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "send_webhook",
    position: 0,
    parent_step_id: null,
    step_config: { url, headers: { "Metadata-Flavor": "Google" }, body_template: "{}" },
  };
}

function automationWithUpdateStep() {
  return {
    id: "a1",
    account_id: ACCOUNT,
    user_id: "u1",
    trigger_type: "new_message_received",
    trigger_config: {},
    is_active: true,
  };
}

function updateStep() {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "update_contact_field",
    position: 0,
    parent_step_id: null,
    step_config: { field: "company", value: "pwned-by-automation" },
  };
}

function customStep(field: string, value: string) {
  return {
    id: "s1",
    automation_id: "a1",
    step_type: "update_contact_field",
    position: 0,
    parent_step_id: null,
    step_config: { field, value },
  };
}

describe("triggerMatches — interactive_reply", () => {
  function automation(reply_ids: string[]): Automation {
    return {
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "menu step",
      trigger_type: "interactive_reply",
      trigger_config: { reply_ids },
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("matches when the tapped id is in reply_ids (exact)", () => {
    expect(
      triggerMatches(automation(["yes", "no"]), { interactive_reply_id: "yes" }),
    ).toBe(true);
  });

  it("does not match a different id", () => {
    expect(
      triggerMatches(automation(["yes"]), { interactive_reply_id: "maybe" }),
    ).toBe(false);
  });

  it("does not match on a substring (exact only)", () => {
    expect(
      triggerMatches(automation(["yes"]), { interactive_reply_id: "yes_please" }),
    ).toBe(false);
  });

  it("does not match when no reply id is present or config is empty", () => {
    expect(triggerMatches(automation(["yes"]), {})).toBe(false);
    expect(triggerMatches(automation([]), { interactive_reply_id: "yes" })).toBe(false);
  });
});

describe("triggerMatches — tag_added", () => {
  function automation(tagId?: string): Automation {
    return {
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "tag follow-up",
      trigger_type: "tag_added",
      trigger_config: tagId ? { tag_id: tagId } : {},
      is_active: true,
      execution_count: 0,
      created_at: "",
      updated_at: "",
    };
  }

  it("matches only the exact tag id", () => {
    expect(triggerMatches(automation("tag-a"), { tag_id: "tag-a" })).toBe(true);
    expect(triggerMatches(automation("tag-a"), { tag_id: "tag-ab" })).toBe(false);
  });

  it("fails closed when the config or event tag is missing", () => {
    expect(triggerMatches(automation(), { tag_id: "tag-a" })).toBe(false);
    expect(triggerMatches(automation("tag-a"), {})).toBe(false);
    expect(triggerMatches(automation("tag-a"), undefined)).toBe(false);
  });
});

describe("tag_added — conversation policy", () => {
  it("records a clear failed step when the contact has no conversation", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [{
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "tag outreach",
      trigger_type: "tag_added",
      trigger_config: { tag_id: "tag-a" },
      is_active: true,
    }];
    h.state.steps = [{
      id: "s1",
      automation_id: "a1",
      step_type: "send_message",
      position: 0,
      parent_step_id: null,
      step_config: { text: "Hello" },
    }];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "tag_added",
      contactId: "c1",
      context: { tag_id: "tag-a" },
    });

    expect(h.state.logUpdates).toContainEqual(expect.objectContaining({
      status: "failed",
      error_message: "tag_added automation cannot send: contact has no existing conversation",
    }));
  });
});

describe("triggerMatches — keyword_match", () => {
  function automation(
    cfg: Partial<KeywordMatchTriggerConfig> & { keywords: string[] },
  ): Automation {
    return {
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      name: "kw",
      trigger_type: "keyword_match",
      trigger_config: { match_type: "contains", ...cfg },
      is_active: true,
    } as unknown as Automation;
  }

  const on = (a: Automation, text: string) =>
    triggerMatches(a, { message_text: text });

  it("keeps `contains` as a raw substring test", () => {
    // Issue #409 asked for this to become word-boundary matching. It
    // deliberately did NOT change: existing automations relying on
    // substring behaviour ("cat" firing on "category") must keep working,
    // and `contains` is the builder's default. `word` is the opt-in fix.
    expect(on(automation({ keywords: ["k"] }), "thanks")).toBe(true);
    expect(on(automation({ keywords: ["cat"] }), "category")).toBe(true);
  });

  it("`word` matches only standalone words", () => {
    const a = automation({ keywords: ["k"], match_type: "word" });
    expect(on(a, "thanks")).toBe(false);
    expect(on(a, "k")).toBe(true);
    expect(on(a, "press k to continue")).toBe(true);
    expect(on(a, "press K!")).toBe(true);
  });

  it("`word` respects punctuation and line edges around the keyword", () => {
    const a = automation({ keywords: ["hi"], match_type: "word" });
    expect(on(a, "hi")).toBe(true);
    expect(on(a, "hi!")).toBe(true);
    expect(on(a, "(hi)")).toBe(true);
    expect(on(a, "say hi.")).toBe(true);
    expect(on(a, "this")).toBe(false);
    expect(on(a, "hiya")).toBe(false);
  });

  it("`word` handles a keyword that itself carries punctuation", () => {
    // `\b` can't do this: /\bhi!\b/ demands a word char after the "!",
    // so it never matches. Hence the lookaround implementation.
    const a = automation({ keywords: ["hi!"], match_type: "word" });
    expect(on(a, "say hi!")).toBe(true);
    expect(on(a, "hi! there")).toBe(true);
  });

  it("`word` treats regex metacharacters in a keyword as literal", () => {
    // Account-supplied free text — an unescaped "(" would throw.
    const a = automation({ keywords: ["c++ (beginner)"], match_type: "word" });
    expect(on(a, "I want the c++ (beginner) course")).toBe(true);
    expect(on(a, "I want the cxx beginner course")).toBe(false);
    expect(() => on(automation({ keywords: ["("], match_type: "word" }), "(")).not.toThrow();
  });

  it("`word` is case-insensitive unless case_sensitive is set", () => {
    expect(on(automation({ keywords: ["Hi"], match_type: "word" }), "hi")).toBe(true);
    expect(
      on(
        automation({ keywords: ["Hi"], match_type: "word", case_sensitive: true }),
        "hi",
      ),
    ).toBe(false);
    expect(
      on(
        automation({ keywords: ["Hi"], match_type: "word", case_sensitive: true }),
        "Hi",
      ),
    ).toBe(true);
  });

  it("`word` finds a space-delimited keyword in a non-Latin script", () => {
    // ASCII `\b` fails outright here — every character of "안녕" is a
    // non-word character to it, so /\b안녕\b/ matches nothing.
    const a = automation({ keywords: ["안녕"], match_type: "word" });
    expect(on(a, "안녕")).toBe(true);
    expect(on(a, "저기 안녕 하세요")).toBe(true);
    // Documented limitation, not an accident: a language written without
    // spaces has no word edge inside a run of characters.
    expect(on(a, "안녕하세요")).toBe(false);
  });

  it("`exact` still requires the whole message to be the keyword", () => {
    const a = automation({ keywords: ["hi"], match_type: "exact" });
    expect(on(a, "hi")).toBe(true);
    expect(on(a, "hi there")).toBe(false);
  });

  it("ignores empty keywords and empty messages in `word` mode", () => {
    expect(on(automation({ keywords: [""], match_type: "word" }), "anything")).toBe(false);
    expect(on(automation({ keywords: ["hi"], match_type: "word" }), "")).toBe(false);
  });
});

// ------------------------------------------------------------
// wait_for_reply — park after Send Buttons / List, resume on reply
// ------------------------------------------------------------

describe("wait_for_reply", () => {
  function menuAutomation(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      trigger_type: "new_message_received",
      trigger_config: {},
      is_active: true,
      ...overrides,
    };
  }

  function step(
    id: string,
    step_type: string,
    position: number,
    step_config: Record<string, unknown>,
    parent?: { id: string; branch: "yes" | "no" },
  ) {
    return {
      id,
      automation_id: "a1",
      step_type,
      position,
      parent_step_id: parent?.id ?? null,
      branch: parent?.branch ?? null,
      step_config,
    };
  }

  const buttons = (wait: boolean) => ({
    kind: "buttons",
    body: "Which service?",
    buttons: [
      { id: "web", title: "Website" },
      { id: "mkt", title: "Marketing" },
    ],
    ...(wait ? { wait_for_reply: true } : {}),
  });
  const say = (text: string) => ({ text });
  const contains = (value: string) => ({
    subject: "message_content",
    operand: "contains",
    value,
  });

  // The user's menu: buttons, then branch on what was tapped, then a
  // closing root step after the condition.
  function userMenu(wait = true) {
    return [
      step("btn", "send_buttons", 0, buttons(wait)),
      step("cond", "condition", 1, contains("Website")),
      step("yes1", "send_message", 0, say("crm.stelltech.ai"), { id: "cond", branch: "yes" }),
      step("no1", "send_message", 0, say("Other options"), { id: "cond", branch: "no" }),
      step("after", "send_message", 2, say("Thanks for contacting")),
    ];
  }

  const sentTexts = () =>
    vi.mocked(engineSendText).mock.calls.map(([a]) => (a as { text: string }).text);

  async function trigger(text: string) {
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { message_text: text, conversation_id: "conv1" },
    });
  }

  function reply(text: string, interactive_reply_id?: string) {
    return resumeAwaitingReply({
      accountId: ACCOUNT,
      contactId: "c1",
      context: { message_text: text, conversation_id: "conv1", interactive_reply_id },
    });
  }

  beforeEach(() => {
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv1" };
    h.state.automations = [menuAutomation()];
  });

  it("parks after the buttons instead of evaluating the condition on the trigger text", async () => {
    h.state.steps = userMenu();

    await trigger("Hii");

    expect(engineSendInteractive).toHaveBeenCalledTimes(1);
    // Neither branch nor the closing step ran yet.
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.pending).toHaveLength(1);
    const parked = h.state.pending[0];
    expect(parked).toMatchObject({
      status: "awaiting_reply",
      account_id: ACCOUNT,
      contact_id: "c1",
      parent_step_id: null,
      branch: null,
      next_step_position: 1,
    });
    const deadline = Date.parse(parked.run_at as string) - Date.now();
    expect(deadline).toBeGreaterThan(23.9 * 3_600_000);
    expect(deadline).toBeLessThanOrEqual(24 * 3_600_000);
    expect(h.state.logUpdates.at(-1)).toMatchObject({ status: "partial" });
  });

  it("resumes with the tapped button, so the condition takes the YES branch", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");

    const consumed = await reply("Website", "web");

    expect(consumed).toBe(true);
    expect(sentTexts()).toEqual(["crm.stelltech.ai", "Thanks for contacting"]);
    expect(h.state.pending[0].status).toBe("done");
    expect(h.state.logUpdates.at(-1)).toMatchObject({ status: "success" });
  });

  it("routes a non-matching reply down the NO branch", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");

    await reply("Marketing", "mkt");

    expect(sentTexts()).toEqual(["Other options", "Thanks for contacting"]);
  });

  it("hands the reply to steps after the wait as {{ message.text }}", async () => {
    h.state.steps = [
      step("btn", "send_buttons", 0, buttons(true)),
      step("echo", "send_message", 1, say("You picked {{ message.text }}")),
    ];
    await trigger("Hii");

    await reply("Website", "web");

    expect(sentTexts()).toEqual(["You picked Website"]);
  });

  it("stops the enclosing scopes when a branch parks, then climbs back out on resume", async () => {
    // Buttons inside the "Hii" YES branch, with a step after them in the
    // branch and another after the condition at the root.
    h.state.steps = [
      step("hii", "condition", 0, contains("Hii")),
      step("btn", "send_buttons", 0, buttons(true), { id: "hii", branch: "yes" }),
      step("inBranch", "send_message", 1, say("in branch"), { id: "hii", branch: "yes" }),
      step("atRoot", "send_message", 1, say("at root")),
    ];

    await trigger("Hii");
    // The root step after the condition must NOT have run ahead.
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.pending[0]).toMatchObject({
      parent_step_id: "hii",
      branch: "yes",
      next_step_position: 1,
    });

    await reply("anything");

    expect(sentTexts()).toEqual(["in branch", "at root"]);
    expect(h.state.logUpdates.at(-1)).toMatchObject({ status: "success" });
  });

  describe("condition branch outcomes reach the root scope", () => {
    const statuses = () =>
      h.state.logUpdates.filter((u) => "status" in u).map((u) => u.status);

    function branchThenRoot() {
      return [
        step("hii", "condition", 0, contains("Hii")),
        step("inBranch", "send_message", 0, say("in branch"), { id: "hii", branch: "yes" }),
        step("atRoot", "send_message", 1, say("at root")),
      ];
    }

    it("stops the run and fails the log when a branch step fails", async () => {
      h.state.steps = branchThenRoot();
      vi.mocked(engineSendText).mockRejectedValueOnce(new MetaApiError("meta down", { httpStatus: 502 }));

      await trigger("Hii");

      expect(sentTexts()).toEqual(["in branch"]);
      expect(statuses().at(-1)).toBe("failed");
      expect(statuses()).not.toContain("success");
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({ error_message: "meta down" }),
      );
    });

    it("fails through every enclosing branch when a nested branch step fails", async () => {
      h.state.steps = [
        step("outer", "condition", 0, contains("Hii")),
        step("inner", "condition", 0, contains("Hii"), { id: "outer", branch: "yes" }),
        step("deep", "send_message", 0, say("deep"), { id: "inner", branch: "yes" }),
        step("afterInner", "send_message", 1, say("after inner"), { id: "outer", branch: "yes" }),
        step("atRoot", "send_message", 1, say("at root")),
      ];
      vi.mocked(engineSendText).mockRejectedValueOnce(new MetaApiError("meta down", { httpStatus: 502 }));

      await trigger("Hii");

      expect(sentTexts()).toEqual(["deep"]);
      expect(statuses().at(-1)).toBe("failed");
      expect(statuses()).not.toContain("success");
    });

    it("leaves the log partial when a branch parks for a reply", async () => {
      h.state.steps = [
        step("hii", "condition", 0, contains("Hii")),
        step("btn", "send_buttons", 0, buttons(true), { id: "hii", branch: "yes" }),
        step("atRoot", "send_message", 1, say("at root")),
      ];

      await trigger("Hii");

      expect(engineSendText).not.toHaveBeenCalled();
      expect(statuses()).toEqual(["partial"]);
    });

    it("fails the log when a branch step fails after resuming from a reply", async () => {
      h.state.steps = [
        step("hii", "condition", 0, contains("Hii")),
        step("btn", "send_buttons", 0, buttons(true), { id: "hii", branch: "yes" }),
        step("inBranch", "send_message", 1, say("in branch"), { id: "hii", branch: "yes" }),
        step("atRoot", "send_message", 1, say("at root")),
      ];
      await trigger("Hii");
      vi.mocked(engineSendText).mockRejectedValueOnce(new MetaApiError("meta down", { httpStatus: 502 }));

      await reply("anything");

      expect(sentTexts()).toEqual(["in branch"]);
      expect(statuses().at(-1)).toBe("failed");
    });

    it("still runs the steps after a condition when its branch succeeds", async () => {
      h.state.steps = branchThenRoot();

      await trigger("Hii");

      expect(sentTexts()).toEqual(["in branch", "at root"]);
      expect(statuses()).toEqual(["success"]);
    });
  });

  it("does not resume a run whose 24h deadline has passed", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");
    h.state.pending[0].run_at = new Date(Date.now() - 1000).toISOString();

    const consumed = await reply("Website", "web");

    expect(consumed).toBe(false);
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.pending[0].status).toBe("awaiting_reply");
  });

  it("supersedes an older waiting run for the same contact", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");
    await trigger("Hii");

    expect(h.state.pending.map((r) => r.status)).toEqual(["superseded", "awaiting_reply"]);
  });

  it("fails the run instead of parking when there is no contact", async () => {
    h.state.automations = [menuAutomation({ trigger_type: "time_based" })];
    h.state.steps = userMenu();

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "time_based",
      contactId: null,
      context: { conversation_id: "conv1" },
    });

    expect(engineSendInteractive).not.toHaveBeenCalled();
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.pending).toHaveLength(0);
    expect(h.state.logUpdates.at(-1)).toMatchObject({
      status: "failed",
      error_message: "send_buttons needs a contact",
    });
  });

  it("fails the run when superseding the older wait errors", async () => {
    h.state.steps = userMenu();
    h.state.pendingUpdateError = { message: "db down" };

    await trigger("Hii");

    expect(h.state.pending).toHaveLength(0);
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.logUpdates.at(-1)).toMatchObject({
      status: "failed",
      error_message: "could not park for reply",
    });
  });

  it("releases the message when the automation was paused while waiting", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");
    h.state.automations = [menuAutomation({ is_active: false })];

    const consumed = await reply("Website", "web");

    expect(consumed).toBe(false);
    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.pending[0].status).toBe("expired");
  });

  it("re-verifies the reply's conversation before sending (GHSA-m4fx-g6pr-hrw8)", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");
    // The conversation no longer resolves inside this account.
    h.state.ownedConversation = null;

    await reply("Website", "web");

    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.logUpdates).toContainEqual(
      expect.objectContaining({ error_message: "conversation does not belong to this account" }),
    );
  });

  it("returns false when nothing is waiting for the contact", async () => {
    expect(await reply("hello")).toBe(false);
  });

  it("without the checkbox, keeps today's single-pass behaviour", async () => {
    h.state.steps = userMenu(false);

    await trigger("Hii");

    expect(h.state.pending).toHaveLength(0);
    // The condition ran immediately against "Hii" — the documented
    // single-pass semantics that wait_for_reply exists to opt out of.
    expect(sentTexts()).toEqual(["Other options", "Thanks for contacting"]);
  });

  it("expires lapsed waits and explains why on the log", async () => {
    h.state.steps = userMenu();
    await trigger("Hii");
    h.state.pending[0].run_at = new Date(Date.now() - 1000).toISOString();

    const expired = await expireAwaitingReplies();

    expect(expired).toBe(1);
    expect(h.state.pending[0].status).toBe("expired");
    expect(h.state.logUpdates.at(-1)).toEqual({ error_message: "no reply within 24h" });
  });

  describe("integrity of parked runs", () => {
    const wait = { amount: 1, unit: "hours" };

    function resumeDue(index = 0) {
      const row = h.state.pending[index];
      return resumePendingExecution({
        id: row.id as string,
        automation_id: row.automation_id as string,
        account_id: ACCOUNT,
        user_id: "u1",
        contact_id: (row.contact_id as string | null) ?? null,
        log_id: (row.log_id as string | null) ?? null,
        parent_step_id: (row.parent_step_id as string | null) ?? null,
        branch: (row.branch as "yes" | "no" | null) ?? null,
        next_step_position: row.next_step_position as number,
        parked_step_id: (row.parked_step_id as string | null) ?? null,
        context: (row.context as Record<string, unknown>) ?? {},
      });
    }

    function waitInBranch() {
      return [
        step("first", "send_message", 0, say("first")),
        step("hii", "condition", 1, contains("Hii")),
        step("wait", "wait", 0, wait, { id: "hii", branch: "yes" }),
        step("afterWait", "send_message", 1, say("after wait"), { id: "hii", branch: "yes" }),
      ];
    }

    it("records which step parked the run", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");

      expect(h.state.pending[0]).toMatchObject({
        status: "pending",
        parked_step_id: "wait",
        parent_step_id: "hii",
        branch: "yes",
      });
    });

    it("fails the run instead of looping when the step parents form a cycle", async () => {
      h.state.steps = [
        step("c1", "condition", 0, contains("x"), { id: "c2", branch: "yes" }),
        step("c2", "condition", 0, contains("x"), { id: "c1", branch: "yes" }),
      ];

      await resumePendingExecution({
        id: "p1",
        automation_id: "a1",
        account_id: ACCOUNT,
        user_id: "u1",
        contact_id: "c1",
        log_id: "log1",
        parent_step_id: "c1",
        branch: "yes",
        next_step_position: 0,
        context: { message_text: "x" },
      });

      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({ error_message: "automation steps form a loop" }),
      );
    });

    it("expires a time wait when the automation was paused", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      vi.mocked(engineSendText).mockClear();
      h.state.automations = [menuAutomation({ is_active: false })];

      await resumeDue();

      expect(engineSendText).not.toHaveBeenCalled();
      expect(h.state.pending[0].status).toBe("expired");
      expect(h.state.logUpdates.at(-1)).toEqual({
        error_message: "automation paused while waiting",
      });
    });

    it("expires a time wait whose step was removed, instead of re-running root steps", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      vi.mocked(engineSendText).mockClear();
      h.state.steps = h.state.steps.filter((s) => s.id === "first");

      await resumeDue();

      expect(engineSendText).not.toHaveBeenCalled();
      expect(h.state.pending[0].status).toBe("expired");
      expect(h.state.logUpdates.at(-1)).toEqual({
        error_message: "the step this run was waiting at was removed or moved out of its branch",
      });
    });

    it("expires a legacy branch row whose parent pointer was nulled", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      vi.mocked(engineSendText).mockClear();
      Object.assign(h.state.pending[0], { parked_step_id: null, parent_step_id: null });

      await resumeDue();

      expect(engineSendText).not.toHaveBeenCalled();
      expect(h.state.pending[0].status).toBe("expired");
    });

    it("resumes after the parked step's current position when steps were reordered", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      vi.mocked(engineSendText).mockClear();
      h.state.steps = [
        step("first", "send_message", 0, say("first")),
        step("hii", "condition", 1, contains("Hii")),
        step("inserted", "send_message", 0, say("inserted before"), { id: "hii", branch: "yes" }),
        step("wait", "wait", 1, wait, { id: "hii", branch: "yes" }),
        step("afterWait", "send_message", 2, say("after wait"), { id: "hii", branch: "yes" }),
      ];

      await resumeDue();

      expect(sentTexts()).toEqual(["after wait"]);
      expect(h.state.pending[0].status).toBe("done");
    });

    it("releases a reply whose waiting step was removed", async () => {
      h.state.steps = userMenu();
      await trigger("Hii");
      h.state.steps = h.state.steps.filter((s) => s.id !== "btn");

      const consumed = await reply("Website", "web");

      expect(consumed).toBe(false);
      expect(engineSendText).not.toHaveBeenCalled();
      expect(h.state.pending[0].status).toBe("expired");
    });

    it("fails the log when the time wait cannot be scheduled", async () => {
      h.state.steps = waitInBranch();
      h.state.pendingInsertError = { message: "db down" };

      await trigger("Hii");

      expect(sentTexts()).toEqual(["first"]);
      const statuses = h.state.logUpdates.filter((u) => "status" in u).map((u) => u.status);
      expect(statuses.at(-1)).toBe("failed");
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({ error_message: "could not schedule the wait" }),
      );
    });

    it("keeps one pending time wait per contact and step, timed from the latest trigger", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      await trigger("Hii");

      expect(h.state.pending.map((r) => r.status)).toEqual(["superseded", "pending"]);
      expect(h.state.pending[0].log_id).not.toBe(h.state.pending[1].log_id);
      expect(h.state.logUpdates).toContainEqual({
        error_message: "superseded by a newer run of this automation for the same contact",
      });
      expect(await claimPendingExecution("p1")).toBe(false);
    });

    it("keeps separate time waits for different contacts", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      await runAutomationsForTrigger({
        accountId: ACCOUNT,
        triggerType: "new_message_received",
        contactId: "c2",
        context: { message_text: "Hii", conversation_id: "conv1" },
      });

      expect(h.state.pending.map((r) => [r.contact_id, r.status])).toEqual([
        ["c1", "pending"],
        ["c2", "pending"],
      ]);
    });

    it("retries once when a concurrent run parked the same wait first", async () => {
      h.state.steps = waitInBranch();
      h.state.pendingInsertErrorsOnce = [{ message: "duplicate key", code: "23505" }];

      await trigger("Hii");

      expect(h.state.pending.map((r) => r.status)).toEqual(["pending"]);
      const statuses = h.state.logUpdates.filter((u) => "status" in u).map((u) => u.status);
      expect(statuses).not.toContain("failed");
    });

    it("fails the log when the wait keeps colliding", async () => {
      h.state.steps = waitInBranch();
      h.state.pendingInsertErrorsOnce = [
        { message: "duplicate key", code: "23505" },
        { message: "duplicate key", code: "23505" },
      ];

      await trigger("Hii");

      expect(h.state.pending).toHaveLength(0);
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({ error_message: "could not schedule the wait" }),
      );
    });

    it("stamps claimed_at when claiming and requeues claims older than the stall window", async () => {
      h.state.steps = waitInBranch();
      await trigger("Hii");
      const claimTime = new Date("2026-10-16T10:00:00Z");

      expect(await claimPendingExecution("p1", claimTime)).toBe(true);
      expect(await claimPendingExecution("p1", claimTime)).toBe(false);
      expect(h.state.pending[0]).toMatchObject({
        status: "running",
        claimed_at: claimTime.toISOString(),
      });

      const early = new Date(claimTime.getTime() + STALLED_CLAIM_MS - 1000);
      expect(await requeueStalledExecutions(early)).toBe(0);
      expect(h.state.pending[0].status).toBe("running");

      const late = new Date(claimTime.getTime() + STALLED_CLAIM_MS + 1000);
      expect(await requeueStalledExecutions(late)).toBe(1);
      expect(h.state.pending[0]).toMatchObject({ status: "pending", claimed_at: null });
    });

    it("never requeues a running run with no claim time", async () => {
      h.state.pending.push({ id: "r1", status: "running", claimed_at: null });

      expect(await requeueStalledExecutions(new Date(Date.now() + 2 * STALLED_CLAIM_MS))).toBe(0);
      expect(h.state.pending[0].status).toBe("running");
    });

    const staleRow = (id: string, age: number, extra: Record<string, unknown> = {}) => ({
      id,
      account_id: ACCOUNT,
      automation_id: "a1",
      contact_id: "c1",
      parked_step_id: "btn",
      log_id: `log-${id}`,
      status: "running",
      claimed_at: "2026-01-01T00:00:00.000Z",
      created_at: new Date(Date.UTC(2026, 0, 1) - age * 1000).toISOString(),
      ...extra,
    });
    const statusOf = (id: string) => h.state.pending.find((r) => r.id === id)!.status;
    const superseded = {
      error_message: en.LibErrors.engine.supersededByNewerRun,
    };

    it("requeues the newest of two stale rows for one key, and every other account's", async () => {
      h.state.pending.push(
        staleRow("older", 60),
        staleRow("newer", 0),
        staleRow("other", 30, { account_id: "acct-2", contact_id: "c2" }),
      );

      expect(await requeueStalledExecutions()).toBe(2);

      expect(statusOf("newer")).toBe("pending");
      expect(statusOf("other")).toBe("pending");
      expect(statusOf("older")).toBe("superseded");
      expect(h.state.logUpdates).toEqual([superseded]);
    });

    it("supersedes a stale row beside a pending one and goes on", async () => {
      h.state.pending.push(
        staleRow("waiting", 0, { status: "pending", claimed_at: null }),
        staleRow("stale", 10),
        staleRow("other", 30, { account_id: "acct-2", contact_id: "c2" }),
      );

      expect(await requeueStalledExecutions()).toBe(1);

      expect(statusOf("waiting")).toBe("pending");
      expect(statusOf("stale")).toBe("superseded");
      expect(statusOf("other")).toBe("pending");
      expect(h.state.logUpdates).toEqual([superseded]);
    });

    it("logs the code of a row that cannot be requeued and goes on", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      h.state.pending.push(
        staleRow("broken", 0),
        staleRow("fine", 10, { contact_id: "c2" }),
      );
      h.state.failUpdateOfPending = "broken";

      expect(await requeueStalledExecutions()).toBe(1);

      expect(statusOf("fine")).toBe("pending");
      expect(statusOf("broken")).toBe("running");
      expect(log).toHaveBeenCalledWith(expect.any(String), "XX002");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret row text");
      log.mockRestore();
    });

    it("supersedes a released run that a pending one has replaced", async () => {
      h.state.pending.push(
        staleRow("claimed", 10),
        staleRow("waiting", 0, { status: "pending", claimed_at: null }),
      );
      h.state.accountLoadFails = true;

      await resumeDue(0);

      expect(statusOf("claimed")).toBe("superseded");
      expect(h.state.logUpdates).toEqual([superseded]);
    });

    it("logs the code when a reply cannot claim its run", async () => {
      h.state.steps = userMenu();
      await trigger("Hii");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      h.state.failUpdateOfPending = "p1";

      expect(await reply("Website", "web")).toBe(false);

      expect(log).toHaveBeenCalledWith(expect.any(String), "XX002");
      expect(engineSendText).not.toHaveBeenCalled();
      log.mockRestore();
    });

    // Three sends of ten minutes each: longer than the stall window in
    // all, shorter for any one step.
    async function requeuedWhileRunning(run: () => Promise<unknown>) {
      const requeued: number[] = [];
      const slowSend = async () => {
        vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
        requeued.push(await requeueStalledExecutions());
        return { whatsapp_message_id: "m1" };
      };
      vi.mocked(engineSendText)
        .mockImplementationOnce(slowSend)
        .mockImplementationOnce(slowSend)
        .mockImplementationOnce(slowSend);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        await run();
      } finally {
        vi.useRealTimers();
      }
      return requeued;
    }
    const threeSends = (first: ReturnType<typeof step>) => [
      first,
      step("s1", "send_message", 1, say("one")),
      step("s2", "send_message", 2, say("two")),
      step("s3", "send_message", 3, say("three")),
    ];

    it("does not requeue a wait run that is still running", async () => {
      h.state.steps = threeSends(step("wait", "wait", 0, wait));
      await trigger("Hii");

      const requeued = await requeuedWhileRunning(async () => {
        await claimPendingExecution("p1");
        await resumeDue();
      });

      expect(requeued).toEqual([0, 0, 0]);
      expect(h.state.pending[0].status).toBe("done");
    });

    it("does not requeue a reply run that is still running", async () => {
      h.state.steps = threeSends(step("btn", "send_buttons", 0, buttons(true)));
      await trigger("Hii");

      const requeued = await requeuedWhileRunning(() => reply("Website", "web"));

      expect(requeued).toEqual([0, 0, 0]);
      expect(h.state.pending[0].status).toBe("done");
    });

    it("stores claimed_at and the reply when a reply claims a run, so a crash requeues it", async () => {
      h.state.steps = userMenu();
      await trigger("Hii");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      try {
        const now = new Date().toISOString();

        await reply("Website", "web");

        // What a process that died just after the claim would leave behind.
        expect(h.state.pending[0]).toMatchObject({
          claimed_at: now,
          run_at: now,
          context: { message_text: "Website", interactive_reply_id: "web" },
        });
        h.state.pending[0].status = "running";
        const late = new Date(Date.now() + STALLED_CLAIM_MS + 1000);
        expect(await requeueStalledExecutions(late)).toBe(1);
        expect(h.state.pending[0]).toMatchObject({ status: "pending", claimed_at: null });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a run that keeps stalling", () => {
    const stale = () => ({
      id: "r1",
      account_id: ACCOUNT,
      log_id: "log1",
      status: "running",
      claimed_at: "2026-01-01T00:00:00.000Z",
      context: { message_text: "x" },
    });

    it("is requeued 3 times, keeping its context, then settled as failed", async () => {
      h.state.pending.push(stale());
      const row = h.state.pending[0];
      const stall = () =>
        Object.assign(row, { status: "running", claimed_at: "2026-01-01T00:00:00.000Z" });

      for (let i = 0; i < 3; i++) {
        stall();
        expect(await requeueStalledExecutions()).toBe(1);
        expect(row.status).toBe("pending");
      }
      expect(row.context).toMatchObject({ message_text: "x" });
      expect(h.state.logUpdates).toEqual([]);

      stall();
      expect(await requeueStalledExecutions()).toBe(0);

      expect(row.status).toBe("failed");
      expect(h.state.logUpdates).toEqual([
        { status: "failed", error_message: en.LibErrors.engine.stalledTooOften },
      ]);
    });

    it("keeps the count out of the run, so a later wait starts afresh", async () => {
      h.state.steps = [
        step("w1", "wait", 0, { amount: 1, unit: "hours" }),
        step("w2", "wait", 1, { amount: 1, unit: "hours" }),
      ];
      await trigger("Hii");
      h.state.pending[0].context = { message_text: "Hii", requeue_count: 2 };
      await claimPendingExecution("p1");
      const row = h.state.pending[0];

      await resumePendingExecution({
        id: "p1",
        automation_id: "a1",
        account_id: ACCOUNT,
        user_id: "u1",
        contact_id: "c1",
        log_id: "log1",
        parent_step_id: null,
        branch: null,
        next_step_position: 1,
        parked_step_id: "w1",
        context: row.context as Record<string, unknown>,
      });

      expect(h.state.pending[1].context).toEqual({ message_text: "Hii" });
    });
  });

  describe("a final status write that fails", () => {
    async function resumeWait(failures: number) {
      h.state.steps = [
        step("w", "wait", 0, { amount: 1, unit: "hours" }),
        step("after", "send_message", 1, say("after wait")),
      ];
      await trigger("Hii");
      await claimPendingExecution("p1");
      h.state.failStatusWrite = { status: "done", times: failures };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const row = h.state.pending[0];
      await resumePendingExecution({
        id: "p1",
        automation_id: "a1",
        account_id: ACCOUNT,
        user_id: "u1",
        contact_id: "c1",
        log_id: "log1",
        parent_step_id: null,
        branch: null,
        next_step_position: 1,
        parked_step_id: "w",
        context: row.context as Record<string, unknown>,
      });
      const calls = [...log.mock.calls];
      log.mockRestore();
      return { row, calls };
    }

    it("is tried again", async () => {
      const { row, calls } = await resumeWait(1);

      expect(row.status).toBe("done");
      expect(calls).toContainEqual([expect.any(String), "XX002"]);
    });

    it("takes the claim off the run, so that it is not replayed", async () => {
      const { row, calls } = await resumeWait(2);

      expect(row).toMatchObject({ status: "running", claimed_at: null });
      expect(JSON.stringify(calls)).not.toContain("secret row text");
      expect(await requeueStalledExecutions(new Date(Date.now() + 2 * STALLED_CLAIM_MS))).toBe(0);
    });
  });

  describe("a condition the database cannot answer", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    const branches = (cfg: Record<string, unknown>) => [
      step("cond", "condition", 0, cfg),
      step("yes1", "send_message", 0, say("yes"), { id: "cond", branch: "yes" }),
      step("no1", "send_message", 0, say("no"), { id: "cond", branch: "no" }),
    ];

    it.each([
      ["a tag", "contact_tags:select", { subject: "tag_presence", operand: "t1" }],
      ["a contact field", "contacts:company", { subject: "contact_field", operand: "company", value: "Acme" }],
    ])("fails the step on %s, taking neither branch", async (_name, failOn, cfg) => {
      h.state.steps = branches(cfg);
      h.state.failOn = failOn;

      await trigger("hi");

      expect(sentTexts()).toEqual([]);
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({
          status: "failed",
          error_message: en.Validation.automations.stepFailed,
        }),
      );
    });

    it("fails a resumed run when the parent condition cannot be looked up", async () => {
      h.state.steps = [
        step("hii", "condition", 0, contains("Hii")),
        step("inBranch", "send_message", 0, say("in branch"), { id: "hii", branch: "yes" }),
      ];
      h.state.pending.push({ id: "p1", account_id: ACCOUNT, status: "running" });
      h.state.failOn = "automation_steps:id, parent_step_id, branch, position";

      await resumePendingExecution({
        id: "p1",
        automation_id: "a1",
        account_id: ACCOUNT,
        user_id: "u1",
        contact_id: "c1",
        log_id: "log1",
        parent_step_id: "hii",
        branch: "yes",
        next_step_position: 0,
        context: { conversation_id: "conv1" },
      });

      expect(h.state.pending[0].status).toBe("failed");
      expect(h.state.logUpdates.at(-1)).toEqual({
        status: "failed",
        error_message: en.Validation.automations.stepFailed,
      });
    });
  });

  describe("condition values", () => {
    it("treats an empty message_content value as no match", async () => {
      h.state.steps = [
        step("cond", "condition", 0, contains("")),
        step("yes1", "send_message", 0, say("yes"), { id: "cond", branch: "yes" }),
        step("no1", "send_message", 0, say("no"), { id: "cond", branch: "no" }),
      ];

      await trigger("anything");

      expect(sentTexts()).toEqual(["no"]);
    });

    it("evaluates time_of_day in the condition's time zone", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T16:30:00Z"));
      try {
        const window = (timezone?: string) => ({
          subject: "time_of_day",
          operand: "18:00-09:00",
          ...(timezone ? { timezone } : {}),
        });
        const branchSteps = (cfg: Record<string, unknown>) => [
          step("cond", "condition", 0, cfg),
          step("yes1", "send_message", 0, say("closed"), { id: "cond", branch: "yes" }),
          step("no1", "send_message", 0, say("open"), { id: "cond", branch: "no" }),
        ];

        h.state.steps = branchSteps(window("Europe/Vilnius"));
        await trigger("hi");
        h.state.steps = branchSteps(window());
        await trigger("hi");

        expect(sentTexts()).toEqual(["closed", "open"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("automation_logs — what a failed step may say", () => {
  const sendStep = () => ({
    id: "s1",
    automation_id: "a1",
    step_type: "send_message",
    position: 0,
    parent_step_id: null,
    step_config: { text: "hi" },
  });

  async function runFailingSend(error: Error) {
    vi.mocked(engineSendText).mockRejectedValueOnce(error);
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv-1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [sendStep()];
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "conv-1" },
    });
    return JSON.stringify(h.state.logUpdates);
  }

  it("stores a generic text for an error of unknown origin", async () => {
    const stored = await runFailingSend(new Error("relation secret_table is gone"));

    expect(stored).toContain('"status":"failed"');
    expect(stored).not.toContain("secret_table");
  });

  it("stores Meta's own message", async () => {
    const stored = await runFailingSend(
      new MetaApiError("Template is paused", { httpStatus: 400 }),
    );

    expect(stored).toContain("Template is paused");
  });

  it("stores no token that Meta quoted", async () => {
    const stored = await runFailingSend(
      new MetaApiError("Bad token EAAGm0PX4ZCpsBAKZCabc123", { httpStatus: 401 }),
    );

    expect(stored).not.toContain("EAAGm0");
  });

  it("stores the tag error's own message for a missing tag", async () => {
    const contactId = "11111111-1111-4111-8111-111111111111";
    h.state.owned = { id: contactId };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        ...sendStep(),
        step_type: "add_tag",
        step_config: { tag_id: "22222222-2222-4222-8222-222222222222" },
      },
    ];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId,
      context: {},
    });

    expect(JSON.stringify(h.state.logUpdates)).toContain(
      en.LibErrors.tags.tagNotFound,
    );
  });

  it("stores no database text when a wait cannot be scheduled", async () => {
    h.state.pendingInsertError = { message: "relation secret_table is gone" };
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      { ...sendStep(), step_type: "wait", step_config: { amount: 1, unit: "hours" } },
    ];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    const stored = JSON.stringify(h.state.logUpdates);
    expect(stored).toContain('"status":"failed"');
    expect(stored).not.toContain("secret_table");
  });
});

describe("account status", () => {
  const LONG_AGO = "2026-01-01T00:00:00.000Z";

  function parked(id: string, accountId: string, status: string) {
    return { id, account_id: accountId, status, claimed_at: LONG_AGO, run_at: LONG_AGO, log_id: null };
  }

  function resume() {
    return resumePendingExecution({
      id: "p1",
      automation_id: "a1",
      account_id: ACCOUNT,
      user_id: "u1",
      contact_id: "c1",
      log_id: null,
      parent_step_id: null,
      branch: null,
      next_step_position: 0,
      context: {},
    });
  }

  beforeEach(() => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("runs no automation for a suspended account", async () => {
    h.state.accountStatus = "suspended";

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.logInserts).toHaveLength(0);
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it("runs no automation when the status cannot be loaded", async () => {
    h.state.accountLoadFails = true;

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    expect(h.state.logInserts).toHaveLength(0);
  });

  it("leaves a waiting reply alone for a suspended account", async () => {
    h.state.accountStatus = "suspended";
    h.state.pending.push({
      ...parked("p1", ACCOUNT, "awaiting_reply"),
      contact_id: "c1",
      run_at: new Date(Date.now() + 60_000).toISOString(),
    });

    const consumed = await resumeAwaitingReply({
      accountId: ACCOUNT,
      contactId: "c1",
      context: { message_text: "hi" },
    });

    expect(consumed).toBe(false);
    expect(h.state.pending[0].status).toBe("awaiting_reply");
  });

  it("does not requeue a stalled run of a suspended account", async () => {
    h.state.statusByAccount = { "acct-2": "suspended" };
    h.state.pending.push(parked("p1", ACCOUNT, "running"), parked("p2", "acct-2", "running"));

    expect(await requeueStalledExecutions()).toBe(1);

    expect(h.state.pending.map((r) => r.status)).toEqual(["pending", "running"]);
  });

  it("does not sweep the waits of a suspended account", async () => {
    h.state.statusByAccount = { "acct-2": "suspended" };
    h.state.pending.push(
      parked("p1", ACCOUNT, "awaiting_reply"),
      parked("p2", "acct-2", "awaiting_reply"),
    );

    expect(await expireAwaitingReplies()).toBe(1);

    expect(h.state.pending.map((r) => r.status)).toEqual(["expired", "awaiting_reply"]);
  });

  it("expires a claimed run of a suspended account without running it", async () => {
    h.state.accountStatus = "suspended";
    h.state.pending.push(parked("p1", ACCOUNT, "running"));

    await resume();

    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.pending[0].status).toBe("expired");
  });

  it("releases a claimed run when the status cannot be loaded", async () => {
    h.state.accountLoadFails = true;
    h.state.pending.push(parked("p1", ACCOUNT, "running"));

    await resume();

    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.pending[0]).toMatchObject({ status: "pending", claimed_at: null });
  });

  it("does not overwrite a run that was expired while it ran", async () => {
    // account_transition expired the row after the cron claimed it.
    h.state.pending.push(parked("p1", ACCOUNT, "expired"));

    await resume();

    expect(h.state.pending[0].status).toBe("expired");
  });

  it("parks no new wait once the account stops being writable", async () => {
    h.state.steps = [
      { ...updateStep(), id: "w", step_type: "wait", step_config: { amount: 1, unit: "hours" } },
    ];
    // Suspended between the dispatch check and the wait step.
    let reads = 0;
    Object.defineProperty(h.state, "accountStatus", {
      configurable: true,
      get: () => (reads++ === 0 ? "active" : "suspended"),
    });

    try {
      await runAutomationsForTrigger({
        accountId: ACCOUNT,
        triggerType: "new_message_received",
        contactId: "c1",
        context: {},
      });
    } finally {
      Object.defineProperty(h.state, "accountStatus", {
        configurable: true,
        writable: true,
        value: "active",
      });
    }

    expect(h.state.pending).toHaveLength(0);
  });
});

describe("a step whose database write fails", () => {
  it("stops the steps after it", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv-1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      updateStep(),
      { ...updateStep(), id: "s2", position: 1, step_type: "send_message", step_config: { text: "no" } },
    ];
    h.state.failOn = "contacts:update";

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "conv-1" },
    });

    expect(engineSendText).not.toHaveBeenCalled();
    expect(h.state.logUpdates.at(-1)!.steps_executed).toHaveLength(1);
  });

  const cases: [string, string, Record<string, unknown>, string][] = [
    ["remove_tag", "remove_tag", { tag_id: "t1" }, "contact_tags:delete"],
    ["assign_conversation", "assign_conversation", { mode: "specific", agent_id: "u2" }, "conversations:update"],
    ["assign_conversation agent lookup", "assign_conversation", { mode: "round_robin" }, "profiles:select"],
    ["update_contact_field", "update_contact_field", { field: "name", value: "x" }, "contacts:update"],
    ["custom field lookup", "update_contact_field", { field: "custom:f1", value: "x" }, "custom_fields:select"],
    ["custom field value", "update_contact_field", { field: "custom:f1", value: "x" }, "contact_custom_values:upsert"],
    ["create_deal", "create_deal", { pipeline_id: "p", stage_id: "s", title: "t" }, "deals:insert"],
    ["create_deal currency lookup", "create_deal", { pipeline_id: "p", stage_id: "s", title: "t" }, "accounts:default_currency"],
    ["close_conversation", "close_conversation", {}, "conversations:update"],
  ];

  it.each(cases)("%s is recorded as failed, without the database text", async (_name, type, config, failOn) => {
    h.state.owned = { id: "c1" };
    h.state.ownedCustomField = { id: "f1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [{ ...updateStep(), step_type: type, step_config: config }];
    h.state.failOn = failOn;

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: {},
    });

    const last = h.state.logUpdates.at(-1)!;
    expect(last).toMatchObject({
      status: "failed",
      error_message: en.Validation.automations.stepFailed,
    });
    expect(last.steps_executed).toMatchObject([{ status: "failed" }]);
    expect(JSON.stringify(h.state.logUpdates)).not.toContain("secret row text");
  });
});

describe("account suspended while a run is going", () => {
  it("does not run the next step and records the run as failed", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep(), { ...updateStep(), id: "second", position: 1 }];
    h.state.onContactUpdate = () => {
      h.state.accountStatus = "suspended";
    };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { message_text: "hi" },
    });

    expect(h.state.updateCalls).toHaveLength(1);
    expect(h.state.logUpdates.at(-1)).toMatchObject({
      status: "failed",
      error_message: en.LibErrors.auth.accountSuspended,
      steps_executed: [
        expect.objectContaining({ status: "success" }),
        expect.objectContaining({
          step_id: "second",
          status: "failed",
          detail: en.LibErrors.auth.accountSuspended,
        }),
      ],
    });
  });

  it("sends with source automation", async () => {
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv-1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      { ...updateStep(), step_type: "send_message", step_config: { text: "hi" } },
    ];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "conv-1" },
    });

    expect(engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ source: "automation" }),
    );
  });
});

describe("runs and their steps stay inside one account", () => {
  function sendingRun(step: Record<string, unknown>) {
    h.state.owned = { id: "c1" };
    h.state.ownedConversation = { id: "conv-1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [{ ...updateStep(), ...step }];
    return runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { conversation_id: "conv-1" },
    });
  }

  const resume = (accountId: string) =>
    resumePendingExecution({
      id: "p1",
      automation_id: "a1",
      user_id: "u1",
      account_id: accountId,
      contact_id: "c1",
      log_id: "log1",
      parent_step_id: null,
      branch: null,
      next_step_position: 0,
      context: {},
    });

  it("does not resume an automation of another account", async () => {
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];
    h.state.pending.push({ id: "p1", account_id: "acct-2", status: "running" });

    await resume("acct-2");

    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.pending[0].status).toBe("failed");
  });

  it("filters every run and log update by account", async () => {
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];
    h.state.pending.push(
      { id: "p1", account_id: ACCOUNT, status: "running" },
      {
        id: "p2",
        account_id: ACCOUNT,
        status: "running",
        log_id: "log2",
        claimed_at: "2020-01-01T00:00:00Z",
        context: {},
      },
    );

    await resume(ACCOUNT);
    await requeueStalledExecutions();
    await sendingRun({ step_type: "wait", step_config: { amount: 1, unit: "hours" } });

    expect(new Set(h.state.rowUpdates.map((u) => u.table))).toEqual(
      new Set(["automation_logs", "automation_pending_executions"]),
    );
    for (const update of h.state.rowUpdates) {
      expect(update.filters).toContainEqual(["eq", "account_id", ACCOUNT]);
    }
  });

  it("records a refused template as a failed step with the reason", async () => {
    const reason = en.LibErrors.send.contactOptedOut;
    vi.mocked(engineSendTemplate).mockRejectedValueOnce(
      new SendRefusedError("contact_opted_out", 409, reason),
    );

    await sendingRun({ step_type: "send_template", step_config: { template_name: "promo" } });

    expect(h.state.logUpdates.at(-1)).toMatchObject({
      status: "failed",
      error_message: reason,
      steps_executed: [expect.objectContaining({ status: "failed", detail: reason })],
    });
  });

  it("sends a template with source automation", async () => {
    await sendingRun({ step_type: "send_template", step_config: { template_name: "promo" } });

    expect(engineSendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ source: "automation" }),
    );
  });

  it("sends buttons with source automation", async () => {
    await sendingRun({
      step_type: "send_buttons",
      step_config: { kind: "buttons", body: "Pick", buttons: [{ id: "a", title: "A" }] },
    });

    expect(engineSendInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ source: "automation" }),
    );
  });

  it("uses the neutral message when the status cannot be loaded mid-run", async () => {
    h.state.owned = { id: "c1" };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep(), { ...updateStep(), id: "second", position: 1 }];
    h.state.onContactUpdate = () => {
      h.state.accountLoadFails = true;
    };

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: "new_message_received",
      contactId: "c1",
      context: { message_text: "hi" },
    });

    expect(h.state.updateCalls).toHaveLength(1);
    expect(h.state.logUpdates.at(-1)).toMatchObject({
      status: "failed",
      error_message: en.LibErrors.send.accountNotWritable,
    });
  });
});
