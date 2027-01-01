import type { SupabaseClient } from "@supabase/supabase-js";

import { parseMediaUrl } from "./media-ref";
import { removeOldAvatars } from "./remove-old-avatars";

/**
 * Remove unused avatar files before an upload. Storage refuses one once a
 * person has ten (migration 084), so cleaning only after a success would lock
 * them out for good.
 *
 * The profile is read afresh, not taken from the screen, which another tab may
 * have left behind. If it cannot be read, nothing is removed.
 */
async function removeUnusedAvatars(
  supabase: Pick<SupabaseClient, "from" | "storage">,
  userId: string,
): Promise<void> {
  try {
    const { data } = await supabase
      .from("profiles")
      .select("avatar_url")
      .eq("user_id", userId)
      .maybeSingle();
    if (!data) return;
    const current = parseMediaUrl(data.avatar_url);
    await removeOldAvatars(
      supabase,
      userId,
      current?.bucket === "avatars" ? current.path : null,
    );
  } catch {
    // The upload is still worth trying.
  }
}

/**
 * Store a new avatar in the person's own folder. Answers the object path, or
 * null when Storage refuses: its text is never for the screen.
 */
export async function uploadAvatar(
  supabase: Pick<SupabaseClient, "from" | "storage">,
  userId: string,
  file: File,
  now: number = Date.now(),
): Promise<string | null> {
  await removeUnusedAvatars(supabase, userId);

  const ext = file.name.split(".").pop()?.toLowerCase() || "png";
  const path = `${userId}/avatar-${now}.${ext}`;
  const { error } = await supabase.storage.from("avatars").upload(path, file, {
    cacheControl: "3600",
    upsert: true,
    contentType: file.type,
  });
  return error ? null : path;
}
