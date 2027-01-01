import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { requireWritable, toErrorResponse } from '@/lib/auth/account'
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  loadAccountState,
  STATUS_RECHECK_EVERY,
} from '@/lib/account-state/load'
import { MAX_RECIPIENTS } from '@/lib/whatsapp/broadcast-core'
import {
  releaseBroadcastQuota,
  reserveBroadcastQuota,
} from '@/lib/whatsapp/broadcast-quota'
import { loadPlanLimit, planLimitResponse } from '@/lib/account-state/limits'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { errorForLog, MetaUnknownDeliveryError, publicErrorText } from '@/lib/errors'
import { UNKNOWN_DELIVERY_ERROR } from '@/lib/broadcast-retry'

const t = getT('Api')

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string
  error?: string
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  phone: string
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[]
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams
}

export async function POST(request: Request) {
  // Gives back the reserved recipients that were never handed to Meta.
  let releaseUnsent: (() => Promise<void>) | null = null

  try {
    // Requires the 'agent' role — `canSendMessages` in lib/auth/roles is
    // explicit that running broadcasts is a write operation and that
    // viewers are read-only.
    //
    // This endpoint writes nothing to the database but the quota counter:
    // it reads the config and template, then calls Meta directly. So
    // unlike the rest of the
    // app there was no RLS policy backstopping a missing role check —
    // resolving `account_id` straight off the profile (which only needs
    // 'viewer') was the ONLY gate, and it let a viewer blast a template
    // to arbitrary phone numbers from the account's WhatsApp number.
    // Nothing about that is recoverable after the fact, so the check has
    // to happen here.
    const { supabase, accountId, userId } = await requireWritable('agent')

    // Per-user broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
    } = body

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : []
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }))
    } else {
      return NextResponse.json(
        {
          error:
            t('broadcast.recipientsRequired'),
        },
        { status: 400 }
      )
    }

    if (recipients.length > MAX_RECIPIENTS) {
      return NextResponse.json(
        { error: t('broadcast.tooManyRecipients', { max: MAX_RECIPIENTS }) },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: t('broadcast.templateNameRequired') },
        { status: 400 }
      )
    }

    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            t('common.whatsappNotConfiguredSetup'),
        },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Load the template row once so sendTemplateMessage can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against Supabase for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const resolvedTemplate = await resolveTemplateRow(
      supabase,
      accountId,
      template_name,
      template_language,
    )
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error:
            t('broadcast.templateMalformed'),
        },
        { status: 500 },
      )
    }
    const templateRow = resolvedTemplate.row

    // Reserve before any send.
    const period = await reserveBroadcastQuota(
      supabaseAdmin(),
      accountId,
      recipients.length,
    )
    if (period === null) {
      return planLimitResponse(
        await loadPlanLimit(
          supabaseAdmin(),
          accountId,
          'plan_limit_broadcast_recipients',
        ),
      )
    }
    let handed = 0
    releaseUnsent = () =>
      releaseBroadcastQuota(
        supabaseAdmin(),
        accountId,
        period,
        recipients.length - handed,
      )

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    for (const [index, recipient] of recipients.entries()) {
      // A suspension during the request stops the rest of it. A status
      // that cannot be loaded counts as not writable.
      if (
        index > 0 &&
        index % STATUS_RECHECK_EVERY === 0 &&
        !(await loadAccountState(supabaseAdmin(), accountId)).writable
      ) {
        const error = getT('LibErrors.send')('accountNotWritable')
        for (const unsent of recipients.slice(index)) {
          results.push({ phone: unsent.phone, status: 'failed', error })
          failedCount++
        }
        break
      }

      const sanitized = sanitizePhoneForMeta(recipient.phone)

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: t('broadcast.invalidPhoneFormat'),
        })
        failedCount++
        continue
      }

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized)
      let sentMessageId: string | null = null
      let lastError: string | null = null
      let lastFailure = ''
      // Counted once, however many variants are tried.
      let requested = false
      const onRequest = () => {
        if (!requested) handed++
        requested = true
      }
      for (const variant of variants) {
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: variant,
            accountId,
            templateName: template_name,
            language: resolvedTemplate.language,
            template: templateRow ?? undefined,
            messageParams: recipient.messageParams,
            params: recipient.params ?? [],
            onRequest,
          })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
          lastFailure = errorForLog(error)
          // Never resent: the customer may already have it.
          if (error instanceof MetaUnknownDeliveryError) {
            lastError = UNKNOWN_DELIVERY_ERROR
            break
          }
          const errorMessage = publicErrorText(error, t('common.unknownError'))
          if (!isRecipientNotAllowedError(errorMessage)) {
            lastError = errorMessage
            break
          }
          lastError = errorMessage
          // retry with next variant
        }
      }

      if (sentMessageId) {
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
        })
        sentCount++
      } else {
        console.error(
          `Failed to send broadcast to recipient ${index + 1} of ${recipients.length}:`,
          lastFailure
        )
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: lastError || t('common.unknownError'),
        })
        failedCount++
      }
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    // requireWritable throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', errorForLog(error))
    return toErrorResponse(error)
  } finally {
    await releaseUnsent?.()
  }
}
