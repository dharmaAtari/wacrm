// ============================================================
// The one answer to a STOP that changed the state (decision 0007).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { errorForLog } from '@/lib/errors'
import { getT } from '@/lib/i18n/translate'
import { withSendPermit } from '@/lib/sending/gate'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'

/**
 * Send and store the confirmation. Never throws. Every value comes from the
 * matched `whatsapp_config` and the signature-verified webhook; `to` is the
 * sender's address as that webhook gave it.
 */
export async function sendStopConfirmation(
  db: SupabaseClient,
  args: {
    accountId: string
    contactId: string
    conversationId: string
    phoneNumberId: string
    accessToken: string
    to: string
  },
): Promise<void> {
  const { accountId, contactId, conversationId, phoneNumberId, accessToken, to } = args
  try {
    const text = getT('LibErrors.send')('stopConfirmation')
    const { messageId } = await withSendPermit(
      {
        accountId,
        contactId,
        phone: to,
        kind: 'session',
        templateCategory: null,
        source: 'system',
      },
      (sender) => sender.text({ phoneNumberId, accessToken, to, text }),
    )
    await persistBotMessage(db, {
      accountId,
      conversationId,
      row: { content_type: 'text', content_text: text, message_id: messageId, status: 'sent' },
      lastMessageText: text,
    })
  } catch (err) {
    console.error('[opt-out] confirmation failed:', errorForLog(err))
  }
}
