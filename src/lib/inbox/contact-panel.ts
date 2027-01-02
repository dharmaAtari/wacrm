import type { SupabaseClient } from "@supabase/supabase-js";
import type { ContactNote, Deal, Tag } from "@/types";

export interface ContactPanelData {
  deals: Deal[];
  notes: ContactNote[];
  tags: (Tag & { contact_tag_id: string })[];
  allTags: Tag[];
  /** Read with the panel: the list row the panel was opened from can be old. */
  optedOutAt: string | null;
}

/**
 * Everything the inbox contact sidebar shows, or null if any part failed, so
 * a failure is never shown as "no tags" or "no deals".
 */
export async function loadContactPanel(
  db: SupabaseClient,
  contactId: string,
): Promise<ContactPanelData | null> {
  try {
    const [deals, notes, tags, allTags, contact] = await Promise.all([
      db
        .from("deals")
        .select("*, stage:pipeline_stages(*)")
        .eq("contact_id", contactId)
        .order("created_at", { ascending: false }),
      db
        .from("contact_notes")
        .select("*")
        .eq("contact_id", contactId)
        .order("created_at", { ascending: false }),
      db.from("contact_tags").select("id, tag_id, tags(*)").eq("contact_id", contactId),
      db.from("tags").select("*").order("name"),
      db.from("contacts").select("opted_out_at").eq("id", contactId).single(),
    ]);
    if (deals.error || notes.error || tags.error || allTags.error || contact.error) return null;

    return {
      deals: (deals.data ?? []) as Deal[],
      notes: (notes.data ?? []) as ContactNote[],
      tags: ((tags.data ?? []) as Record<string, unknown>[])
        .filter((row) => row.tags)
        .map((row) => ({ ...(row.tags as Tag), contact_tag_id: row.id as string })),
      allTags: (allTags.data ?? []) as Tag[],
      optedOutAt: (contact.data?.opted_out_at as string | null | undefined) ?? null,
    };
  } catch {
    return null;
  }
}

/** A browser cannot clear an opt-out, so a null answer may just be an older read. */
export function keepOptOut(seen: string | null, loaded: string | null): string | null {
  return loaded ?? seen;
}

/**
 * The list row stands in only until the panel has read the contact: the row can
 * be older than a START.
 */
export function shownOptOut(
  seen: string | null,
  listValue: string | null | undefined,
  panelRead: boolean,
): string | null {
  return seen ?? (panelRead ? null : (listValue ?? null));
}
