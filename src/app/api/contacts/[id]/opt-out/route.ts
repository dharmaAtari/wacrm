import { NextResponse } from 'next/server'

import { requireWritable, toErrorResponse } from '@/lib/auth/account'
import { errorForLog } from '@/lib/errors'
import { getT } from '@/lib/i18n/translate'
import { endContactRuns } from '@/lib/sending/opt-out'

const t = getT('Api')

/**
 * Mark a contact as opted out, and end what is waiting to message them. There
 * is no way back from here: only the contact can opt in again (decision 0007).
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireWritable('agent')
    const { id: contactId } = await params

    // As the caller, so row-level security applies. The database sets the time
    // and the source itself (migration 087).
    const { data, error } = await supabase
      .from('contacts')
      .update({ opted_out_at: new Date().toISOString() })
      .eq('id', contactId)
      .eq('account_id', accountId)
      .select('opted_out_at')
      .maybeSingle()
    // 22P02: the id is not a uuid, so there is no such contact.
    if (error && error.code !== '22P02') {
      console.error('[contacts/opt-out] save failed:', error.code)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    if (!data) {
      return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    }

    // The opt-out is saved: a failure here must not report otherwise.
    try {
      await endContactRuns(accountId, contactId)
    } catch (err) {
      console.error('[contacts/opt-out] ending runs failed:', errorForLog(err))
    }

    return NextResponse.json({ opted_out_at: data.opted_out_at })
  } catch (error) {
    return toErrorResponse(error)
  }
}
