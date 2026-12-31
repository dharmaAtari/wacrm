import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// The one service-role client. It skips row-level security, so every
// query made with it must filter by an `account_id` that came from a
// checked session, API key or webhook. Server code only.
let client: SupabaseClient | null = null

export function supabaseAdmin(): SupabaseClient {
  if (!client) {
    // Built on first use: a build without these variables must not fail.
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
    if (!serviceRoleKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
    client = createClient(url, serviceRoleKey)
  }
  return client
}
