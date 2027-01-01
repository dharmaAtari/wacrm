import { settleIfStillOpen } from "./late-results";

/**
 * Who owns the one attachment a composer has uploaded but not sent. Whatever
 * it drops (replaced, removed, or left behind by a switch) is deleted.
 */
export function createStagedUploadSlot(remove: (path: string) => void) {
  let held: string | null = null;
  let open = true;

  const discard = () => {
    if (held) remove(held);
    held = null;
  };

  return {
    isOpen: () => open,
    enter() {
      open = true;
    },
    /** The agent left the conversation. */
    leave() {
      open = false;
      discard();
    },
    discard,
    /** The upload now belongs to a sent message: forget it, do not delete. */
    handOff() {
      held = null;
    },
    /** The finished upload, or null if the agent has left since it started. */
    async stage<T extends { path: string }>(upload: PromiseLike<T>): Promise<T | null> {
      const settled = await settleIfStillOpen(
        upload,
        () => open,
        (late) => remove(late.path),
      );
      if (!settled.stillOpen) return null;
      discard();
      held = settled.value.path;
      return settled.value;
    },
  };
}
