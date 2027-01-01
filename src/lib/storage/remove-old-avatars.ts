import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Remove a person's avatar files other than those in `keepPaths`, the ones in use. The
 * database lets them keep ten (migration 084).
 *
 * Best-effort: a failure here is not the save's failure. What is left is
 * removed at a later upload.
 */
export async function removeOldAvatars(
  supabase: Pick<SupabaseClient, "storage">,
  userId: string,
  keepPaths: readonly string[],
): Promise<void> {
  try {
    const bucket = supabase.storage.from("avatars");
    const { data } = await bucket.list(userId);
    const old = (data ?? [])
      // A folder has no id.
      .filter((entry) => entry.id)
      .map((entry) => `${userId}/${entry.name}`)
      .filter((path) => !keepPaths.includes(path));
    if (old.length > 0) await bucket.remove(old);
  } catch {
    // See above.
  }
}
