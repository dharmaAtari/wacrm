import { describe, expect, it, vi } from "vitest";
import type { Conversation } from "@/types";
import {
  forConversation,
  patchOpenConversation,
  settleIfStillOpen,
} from "./late-results";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("settleIfStillOpen", () => {
  it("hands the result over when the conversation is still open", async () => {
    const onAbandoned = vi.fn();
    const result = await settleIfStillOpen(Promise.resolve("draft"), () => true, onAbandoned);
    expect(result).toEqual({ stillOpen: true, value: "draft" });
    expect(onAbandoned).not.toHaveBeenCalled();
  });

  it("withholds an upload that finishes after a switch and cleans it up", async () => {
    const upload = deferred<{ path: string }>();
    const onAbandoned = vi.fn();
    let open = true;
    const pending = settleIfStillOpen(upload.promise, () => open, onAbandoned);

    open = false;
    upload.resolve({ path: "account-1/a.pdf" });

    expect(await pending).toEqual({ stillOpen: false });
    expect(onAbandoned).toHaveBeenCalledWith({ path: "account-1/a.pdf" });
  });

  it("swallows a failure that arrives after a switch", async () => {
    const work = deferred<string>();
    let open = true;
    const pending = settleIfStillOpen(work.promise, () => open);

    open = false;
    work.reject(new Error("late"));

    expect(await pending).toEqual({ stillOpen: false });
  });

  it("still reports a failure while the conversation is open", async () => {
    await expect(
      settleIfStillOpen(Promise.reject(new Error("boom")), () => true),
    ).rejects.toThrow("boom");
  });
});

describe("patchOpenConversation", () => {
  const conversation = { id: "b", status: "open" } as Conversation;

  it("patches the open conversation", () => {
    expect(patchOpenConversation(conversation, "b", { status: "closed" })?.status).toBe("closed");
  });

  it("does not apply a late change for A onto B", () => {
    expect(patchOpenConversation(conversation, "a", { status: "closed" })).toBe(conversation);
  });

  it("stays empty when nothing is open", () => {
    expect(patchOpenConversation(null, "a", { status: "closed" })).toBeNull();
  });
});

describe("forConversation", () => {
  const reply = { conversationId: "a", id: "m1" };

  it("hands the reply-to to the conversation it was quoted from", () => {
    expect(forConversation(reply, "a")).toBe(reply);
  });

  it("never hands it to another conversation", () => {
    expect(forConversation(reply, "b")).toBeNull();
    expect(forConversation(reply, undefined)).toBeNull();
    expect(forConversation(null, "a")).toBeNull();
  });
});
