import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Marks a contact as opted out from the browser. Returns the time the database
 * recorded, or null if nothing was saved. The database sets the time and the
 * source itself, and refuses to clear them (migration 087).
 */
export async function markContactOptedOut(
  db: SupabaseClient,
  contactId: string,
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from("contacts")
      .update({ opted_out_at: new Date().toISOString() })
      .eq("id", contactId)
      // A write that row-level security hides changes no row and is not an
      // error, so ask for the row back.
      .select("opted_out_at")
      .single();
    if (error) return null;
    return (data?.opted_out_at as string | null | undefined) ?? null;
  } catch {
    return null;
  }
}
