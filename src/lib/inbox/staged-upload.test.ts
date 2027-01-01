import { describe, expect, it, vi } from "vitest";
import { createStagedUploadSlot } from "./staged-upload";

const upload = (path: string) => Promise.resolve({ path });

function deferred() {
  let resolve!: (value: { path: string }) => void;
  const promise = new Promise<{ path: string }>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createStagedUploadSlot", () => {
  it("holds a finished upload and removes it when the agent leaves", async () => {
    const remove = vi.fn();
    const slot = createStagedUploadSlot(remove);
    expect(await slot.stage(upload("a"))).toEqual({ path: "a" });
    expect(remove).not.toHaveBeenCalled();

    slot.leave();
    expect(remove).toHaveBeenCalledExactlyOnceWith("a");
    expect(slot.isOpen()).toBe(false);
  });

  it("removes, and never returns, an upload that finishes after leaving", async () => {
    const remove = vi.fn();
    const slot = createStagedUploadSlot(remove);
    const work = deferred();
    const pending = slot.stage(work.promise);

    slot.leave();
    work.resolve({ path: "late" });

    expect(await pending).toBeNull();
    expect(remove).toHaveBeenCalledExactlyOnceWith("late");
  });

  it("removes the replaced upload", async () => {
    const remove = vi.fn();
    const slot = createStagedUploadSlot(remove);
    await slot.stage(upload("a"));
    await slot.stage(upload("b"));
    expect(remove).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("removes a discarded upload once", async () => {
    const remove = vi.fn();
    const slot = createStagedUploadSlot(remove);
    await slot.stage(upload("a"));
    slot.discard();
    slot.leave();
    expect(remove).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("keeps sent media when the agent then leaves", async () => {
    const remove = vi.fn();
    const slot = createStagedUploadSlot(remove);
    await slot.stage(upload("a"));
    slot.handOff();
    slot.leave();
    expect(remove).not.toHaveBeenCalled();
  });

  it("accepts uploads again after being re-entered (strict mode)", async () => {
    const slot = createStagedUploadSlot(vi.fn());
    slot.leave();
    slot.enter();
    expect(await slot.stage(upload("a"))).toEqual({ path: "a" });
  });
});
