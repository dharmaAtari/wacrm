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
