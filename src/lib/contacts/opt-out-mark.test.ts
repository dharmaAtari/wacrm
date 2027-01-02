import { afterEach, describe, expect, it, vi } from "vitest";
import { markContactOptedOut } from "./opt-out-mark";

function answer(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("markContactOptedOut", () => {
  it("asks the server and returns the time it saved", async () => {
    const fetchMock = answer({ opted_out_at: "2027-01-02T10:00:00Z" });

    expect(await markContactOptedOut("c1")).toBe("2027-01-02T10:00:00Z");
    expect(fetchMock.mock.calls).toEqual([["/api/contacts/c1/opt-out", { method: "POST" }]]);
  });

  it.each([
    ["the request is refused", { error: "no" }, 403],
    ["the save fails", { opted_out_at: "2027-01-02T10:00:00Z" }, 500],
    ["the answer holds no time", { opted_out_at: null }, 200],
  ])("reports nothing saved when %s", async (_name, body, status) => {
    answer(body, status);

    expect(await markContactOptedOut("c1")).toBeNull();
  });

  it("reports nothing saved when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));

    expect(await markContactOptedOut("c1")).toBeNull();
  });
});
