import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
} from '@/lib/flows/meta-send'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  persistBotMessage,
  resolveEngineRecipient,
  sendWithPhoneVariants,
  type EngineSendSource,
} from '@/lib/whatsapp/engine-send'
import { withSendPermit, type Sender } from '@/lib/sending/gate'
import {
  resolveTemplateRow,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body'
import { templateSendCategory } from '@/lib/whatsapp/template-send-category'
import { supabaseAdmin } from './admin-client'
import { getT } from '@/lib/i18n/translate'
import { UserFacingError } from '@/lib/errors'

const t = getT('LibErrors')

// ------------------------------------------------------------
// Automation-side Meta sender.
//
// Mirrors the logic in src/app/api/whatsapp/send/route.ts but uses
// the service-role client (engine has no cookies) and accepts the
// user / conversation / contact identifiers the engine already has
// on hand. Kept here (rather than refactoring the user-facing send
// route) to avoid risk to the working manual-send path — they can
// converge in a later refactor.
// ------------------------------------------------------------

interface SendTextArgs {
  /** Account-level tenancy key. Drives contact + whatsapp_config
   *  lookups so an automation authored by user A still sends through
   *  the WhatsApp number user B saved on the same account. */
  accountId: string
  /** Original author of the automation/flow — used for INSERT audit
   *  columns (messages.sender_id-ish) and for resolving the agent's
   *  identity in logs. Not consulted for tenancy. */
  userId: string
  conversationId: string
  contactId: string
  source: EngineSendSource
  text: string
}

interface SendTemplateArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  source: EngineSendSource
  templateName: string
  language?: string
  params?: string[]
}

export async function engineSendText(args: SendTextArgs): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'text' })
}

export async function engineSendTemplate(
  args: SendTemplateArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'template' })
}

interface SendInteractiveArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  source: EngineSendSource
  payload: InteractiveMessagePayload
}

/**
 * Send an interactive (reply-buttons or list) message from the
 * automation engine.
 *
 * Delegates to the Flows interactive senders
 * (`engineSendInteractiveButtons` / `engineSendInteractiveList`), which
 * already own the account-scoped lookup, phone-variant retry, and the
 * `messages` insert with `interactive_payload` + `sender_type='bot'`.
 * Both engines want identical behaviour here, so there's one
 * implementation rather than a second hand-rolled copy that could drift.
 */
export async function engineSendInteractive(
  args: SendInteractiveArgs,
): Promise<{ whatsapp_message_id: string }> {
  const { payload, accountId, userId, conversationId, contactId, source } = args
  const common = { accountId, userId, conversationId, contactId, source }
  if (payload.kind === 'buttons') {
    return engineSendInteractiveButtons({
      ...common,
      bodyText: payload.body,
      headerText: payload.header,
      footerText: payload.footer,
      buttons: payload.buttons,
    })
  }
  return engineSendInteractiveList({
    ...common,
    bodyText: payload.body,
    buttonLabel: payload.button_label,
    headerText: payload.header,
    footerText: payload.footer,
    sections: payload.sections,
  })
}

type SendInput =
  | (SendTextArgs & { kind: 'text' })
  | (SendTemplateArgs & { kind: 'template' })

async function sendViaMeta(input: SendInput): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()

  const recipient = await resolveEngineRecipient(db, input)

  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', input.accountId)
    .single()
  if (configErr || !config) {
    throw new UserFacingError(t('send.notConfigured'))
  }

  const accessToken = decrypt(config.access_token)

  // Local template row. A missing row is fine: the send still goes
  // out, we just can't reconstruct the text the customer saw.
  const resolved =
    input.kind === 'template'
      ? await resolveTemplateRow(
          db,
          input.accountId,
          input.templateName,
          input.language,
          config.waba_id,
        )
      : null
  const templateRow = resolved?.row ?? null

  const attempt = async (sender: Sender, phone: string): Promise<string> => {
    if (input.kind === 'template') {
      const r = await sender.template({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        accountId: input.accountId,
        // The row also gives the gate its category.
        templateName: templateRow?.name ?? input.templateName,
        // A step may name none, or another form of the row's.
        language: resolved?.language,
        template: templateRow ?? undefined,
        params: input.params,
      })
      return r.messageId
    }
    const r = await sender.text({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: input.text,
    })
    return r.messageId
  }

  // One permit for the message, whichever form of the number lands.
  const waMessageId = await withSendPermit(
    {
      accountId: input.accountId,
      contactId: recipient.contact.id,
      phone: recipient.sendTarget.target,
      kind: input.kind === 'template' ? 'template' : 'session',
      templateCategory: templateSendCategory(templateRow, resolved?.language ?? 'en_US'),
      source: input.source,
    },
    (sender) =>
      sendWithPhoneVariants(db, recipient, (phone) => attempt(sender, phone)),
  )

  const content_type = input.kind === 'template' ? 'template' : 'text'
  // Templates persist the substituted body, same as the manual and
  // public-API send paths. This was unconditionally null, so every
  // automation template send rendered as an empty bubble.
  const content_text =
    input.kind === 'text'
      ? input.text
      : templateContentText(templateRow, input.params ?? [])
  const template_name = input.kind === 'template' ? input.templateName : null

  await persistBotMessage(db, {
    accountId: input.accountId,
    conversationId: input.conversationId,
    row: {
      content_type,
      content_text,
      media_url: templateHeaderMediaUrl(templateRow),
      template_name,
      message_id: waMessageId,
      status: 'sent',
    },
    lastMessageText:
      input.kind === 'template'
        ? (content_text ?? `[template:${input.templateName}]`)
        : input.text,
  })

  return { whatsapp_message_id: waMessageId }
}
