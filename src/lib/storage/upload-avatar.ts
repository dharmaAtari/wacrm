import type { SupabaseClient } from "@supabase/supabase-js";

import { parseMediaUrl } from "./media-ref";
import { removeOldAvatars } from "./remove-old-avatars";

/**
 * Remove a person's avatar files that their profile does not use. Storage
 * refuses an upload once they have ten (migration 084), so this runs before an
 * upload as well as after a save.
 *
 * The profile is read afresh, not taken from the screen, which another tab may
 * have left behind. `uploadedPath` is kept too. If the profile cannot be read,
 * or its address names the person but no file can be made of it, nothing is
 * removed.
 */
export async function removeUnusedAvatars(
  supabase: Pick<SupabaseClient, "from" | "storage">,
  userId: string,
  uploadedPath?: string,
): Promise<void> {
  try {
    const { data } = await supabase
      .from("profiles")
      .select("avatar_url")
      .eq("user_id", userId)
      .maybeSingle();
    if (!data) return;
    const address: string = data.avatar_url ?? "";
    const current = parseMediaUrl(address);
    if (!current && address.toLowerCase().includes(userId.toLowerCase())) return;

    const keep: string[] = [];
    if (current?.bucket === "avatars") keep.push(current.path);
    if (uploadedPath) keep.push(uploadedPath);
    await removeOldAvatars(supabase, userId, keep);
  } catch {
    // Best-effort: what is left is removed at a later upload.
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
