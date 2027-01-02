/**
 * Marks a contact as opted out. The server saves it and ends what is waiting to
 * message them. Returns the time the database recorded, or null if nothing was
 * saved.
 */
export async function markContactOptedOut(contactId: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/contacts/${contactId}/opt-out`, { method: "POST" });
    if (!res.ok) return null;
    const body = (await res.json()) as { opted_out_at?: string | null };
    return body.opted_out_at ?? null;
  } catch {
    return null;
  }
}
