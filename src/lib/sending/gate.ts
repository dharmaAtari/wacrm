// ============================================================
// The send gate (migration 087, decision 0007): every message is
// authorised once, before any call to Meta.
//
// `authorize_send` runs with the service role. `accountId` must come
// from a checked session, API key or webhook.
// ============================================================

import { STATE_MESSAGE_KEYS, writeRefusalCode } from '@/lib/account-state/status'
import { loadPlanLimit, planLimitMessage } from '@/lib/account-state/limits'
import { MetaUnknownDeliveryError, UserFacingError } from '@/lib/errors'
import { getT } from '@/lib/i18n/translate'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { releaseBroadcastQuota } from '@/lib/whatsapp/broadcast-quota'
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendReactionMessage,
  sendTemplateMessage,
  sendTextMessage,
  type MetaSendResult,
} from '@/lib/whatsapp/meta-api'
import { phoneVariants } from '@/lib/whatsapp/phone-utils'
import { isBusinessScopedUserId } from '@/lib/whatsapp/wa-identity'

export interface SendContext {
  accountId: string
  contactId: string | null
  /**
   * The exact address being sent to: the phone number, or the WhatsApp user
   * id of a contact without one. The opt-out is looked up by it.
   */
  phone: string | null
  kind: 'session' | 'template' | 'reaction'
  /** As the database spells it: 'Marketing', 'Utility', 'Authentication'. */
  templateCategory: string | null
  source: 'inbox' | 'api' | 'automation' | 'flow' | 'ai' | 'broadcast' | 'system'
  /** The quota was reserved already, as for a broadcast. */
  prepaid?: boolean
}

export interface Sender {
  text: typeof sendTextMessage
  template: typeof sendTemplateMessage
  media: typeof sendMediaMessage
  buttons: typeof sendInteractiveButtons
  list: typeof sendInteractiveList
  reaction: typeof sendReactionMessage
}

export type SendRefusalCode =
  | 'account_pending'
  | 'account_suspended'
  | 'account_cancelled'
  | 'contact_opted_out'
  | 'plan_limit_broadcast_recipients'
  | 'contact_not_found'

/** The gate said no. Nothing was sent or charged. */
export class SendRefusedError extends UserFacingError {
  readonly code: SendRefusalCode
  readonly status: number

  constructor(code: SendRefusalCode, status: number, message: string) {
    super(message)
    this.name = 'SendRefusedError'
    this.code = code
    this.status = status
  }
}

interface Permit {
  result?: unknown
  status?: string | null
  period?: string | null
}

async function refusal(accountId: string, permit: Permit): Promise<Error> {
  switch (permit.result) {
    case 'account_not_writable': {
      const code = writeRefusalCode(permit.status) ?? 'account_suspended'
      return new SendRefusedError(code, 403, getT('LibErrors.auth')(STATE_MESSAGE_KEYS[code]))
    }
    case 'contact_opted_out':
      return new SendRefusedError(
        'contact_opted_out',
        409,
        getT('LibErrors.send')('contactOptedOut'),
      )
    case 'plan_limit_broadcast_recipients': {
      const code = 'plan_limit_broadcast_recipients'
      const limit = await loadPlanLimit(supabaseAdmin(), accountId, code)
      return new SendRefusedError(code, 402, planLimitMessage(limit))
    }
    case 'contact_not_found':
      return new SendRefusedError(
        'contact_not_found',
        404,
        getT('LibErrors.send')('contactNotFound'),
      )
    default:
      return new Error('authorize_send answered an unknown result')
  }
}

/**
 * Whether `to` is the address the gate was asked about, or another form of it:
 * padding, or for a phone number a trunk 0 put in or taken out. A WhatsApp
 * user id has one form.
 */
function isAuthorisedAddress(phone: string | null, to: unknown): boolean {
  const authorised = phone?.trim()
  if (!authorised || typeof to !== 'string') return false
  const address = to.trim()
  if (isBusinessScopedUserId(authorised)) return address === authorised
  return phoneVariants(authorised).includes(address)
}

/**
 * Ask the gate, then run `work` with the only sender that permit allows. One
 * permit is one message: a retry with another form of the number stays inside
 * `work`. The sender refuses any other address or account. A charged unit is
 * given back once when `work` ends, by returning or throwing, with no template
 * request handed to Meta and no unknown delivery.
 */
export async function withSendPermit<T>(
  ctx: SendContext,
  work: (sender: Sender) => Promise<T>,
): Promise<T> {
  const db = supabaseAdmin()
  const { data, error } = await db.rpc('authorize_send', {
    p_account_id: ctx.accountId,
    p_contact_id: ctx.contactId,
    p_phone: ctx.phone,
    p_kind: ctx.kind,
    p_category: ctx.templateCategory,
    p_source: ctx.source,
    p_prepaid: ctx.prepaid ?? false,
  })
  if (error) throw new Error(`authorize_send failed: ${error.code}`)
  const permit = (data ?? {}) as Permit
  if (permit.result !== 'ok') throw await refusal(ctx.accountId, permit)

  let handedToMeta = false
  let deliveryUnknown = false

  function guarded<A extends { to: string; accountId?: string }>(
    kind: SendContext['kind'],
    send: (args: A) => Promise<MetaSendResult>,
    takesAccountId = false,
  ) {
    return async (args: A) => {
      if (ctx.kind !== kind) throw new Error(`a ${kind} send does not fit a ${ctx.kind} permit`)
      if (!isAuthorisedAddress(ctx.phone, args.to)) {
        throw new Error('the send address is not the authorised one')
      }
      if (takesAccountId && args.accountId !== ctx.accountId) {
        throw new Error('the send account is not the authorised one')
      }
      try {
        return await send(args)
      } catch (err) {
        if (err instanceof MetaUnknownDeliveryError) deliveryUnknown = true
        throw err
      }
    }
  }

  const sender: Sender = {
    text: guarded('session', sendTextMessage),
    media: guarded('session', sendMediaMessage, true),
    buttons: guarded('session', sendInteractiveButtons),
    list: guarded('session', sendInteractiveList),
    reaction: guarded('reaction', sendReactionMessage),
    template: guarded(
      'template',
      (args: Parameters<typeof sendTemplateMessage>[0]) =>
        sendTemplateMessage({
          ...args,
          onRequest: () => {
            args.onRequest?.()
            handedToMeta = true
          },
        }),
      true,
    ),
  }

  const giveBackUnused = async () => {
    if (permit.period && !handedToMeta && !deliveryUnknown) {
      await releaseBroadcastQuota(db, ctx.accountId, permit.period, 1)
    }
  }

  let result: T
  try {
    result = await work(sender)
  } catch (err) {
    if (err instanceof MetaUnknownDeliveryError) deliveryUnknown = true
    await giveBackUnused()
    throw err
  }
  await giveBackUnused()
  return result
}
