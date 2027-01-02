import type { MessageTemplate } from '@/types'

/**
 * The category a send of `row` in `language` counts as, for the quota. The
 * row's own only when Meta accepted it (a failed submission keeps the category
 * the browser asked for) and it is the translation being sent: Meta
 * categorises each language apart. Otherwise Marketing. Null without a row.
 */
export function templateSendCategory(
  row: MessageTemplate | null,
  language: string
): MessageTemplate['category'] | null {
  if (!row) return null;
  if (!row.meta_template_id || row.language !== language) return 'Marketing';
  return row.category ?? 'Marketing';
}

/** Whether the row's category was reported for the account's current WABA. */
export function isSameWaba(
  rowWabaId: string | null | undefined,
  wabaId: string | null | undefined
): boolean {
  return !!rowWabaId && rowWabaId === wabaId;
}
