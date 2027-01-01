import type { Conversation } from "@/types";

export type Settled<T> = { stillOpen: true; value: T } | { stillOpen: false };

/**
 * Await work started for one customer. If they are no longer open when it
 * finishes, the result (or error) is withheld so it cannot land on another
 * customer, and `onAbandoned` releases whatever the work created.
 */
export async function settleIfStillOpen<T>(
  work: PromiseLike<T>,
  isStillOpen: () => boolean,
  onAbandoned?: (value: T) => void,
): Promise<Settled<T>> {
  let value: T;
  try {
    value = await work;
  } catch (error) {
    if (!isStillOpen()) return { stillOpen: false };
    throw error;
  }
  if (!isStillOpen()) {
    onAbandoned?.(value);
    return { stillOpen: false };
  }
  return { stillOpen: true, value };
}

/** Apply a change to the open conversation only if it is the one it was for. */
export function patchOpenConversation(
  open: Conversation | null,
  conversationId: string,
  patch: Partial<Conversation>,
): Conversation | null {
  return open?.id === conversationId ? { ...open, ...patch } : open;
}

/** Per-conversation state, such as a reply-to, only for the one it came from. */
export function forConversation<T extends { conversationId: string }>(
  state: T | null,
  conversationId: string | undefined,
): T | null {
  return state && state.conversationId === conversationId ? state : null;
}
