import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { getMediaUrl, openMediaStream } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers'
import { isMetaMediaId } from '@/lib/whatsapp/meta-media-url'
import { errorForLog } from '@/lib/errors'

const t = getT('Api')

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params

    if (!mediaId || !isMetaMediaId(mediaId)) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      )
    }

    const session = await getSessionUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const limit = checkRateLimit(`whatsapp-media:${user.id}`, RATE_LIMITS.whatsappMedia)
    if (!limit.success) return rateLimitResponse(limit)

    // whatsapp_config is per account, not per user.
    const accountId = await resolveProfileAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { error: t('common.profileNotLinked') },
        { status: 403 },
      )
    }

    // Meta's media ids are not ours, so a token that happens to reach another
    // business's file would fetch it. Only a message a customer sent to this
    // account proves ownership: the webhook alone writes those rows, while a
    // signed-in agent can insert their own with any media_url (migration 066).
    const { data: owned, error: ownedError } = await supabase
      .from('messages')
      .select('id, conversations!inner(account_id)')
      .eq('media_url', `/api/whatsapp/media/${mediaId}`)
      .eq('sender_type', 'customer')
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()

    if (ownedError) {
      console.error('Error in WhatsApp media GET: ownership lookup', ownedError.code)
      return NextResponse.json(
        { error: t('media.fetchFailed') },
        { status: 500 }
      )
    }
    if (!owned) {
      return NextResponse.json({ error: t('media.notFound') }, { status: 404 })
    }

    // Fetch and decrypt WhatsApp config
    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Get the download URL from Meta
    const mediaInfo = await getMediaUrl({ mediaId, accessToken })

    const { stream, contentType, contentLength } = await openMediaStream({
      downloadUrl: mediaInfo.url,
      accessToken,
    })

    const headers = new Headers(mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType))
    if (contentLength !== null) headers.set('Content-Length', String(contentLength))

    return new Response(stream, { status: 200, headers })
  } catch (error) {
    console.error('Error in WhatsApp media GET:', errorForLog(error))
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    )
  }
}
