import { randomInt, randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { API_SCOPES } from '../../../src/lib/api-keys/scopes'
import { encrypt } from '../../../src/lib/whatsapp/encryption'
import { appFetch, type AppRequest } from './app'
import { admin, createTestUser, signIn, type TestUser } from './users'

// Two businesses for the cross-account test. Everything here hangs off an
// account that removeTestUsers deletes, apart from the stored files.
//
// Nothing seeded can act on its own: automations are inactive, flows are
// drafts, webhook endpoints are off and point at a name that cannot resolve,
// and phone numbers are from the range kept for fiction.

export interface Login extends TestUser {
  cookie: string
}

export interface Business extends Login {
  apiKey: string
}

export async function createLogin(): Promise<Login> {
  const user = await createTestUser()
  const session = await signIn(user.email, user.password)
  if (session.error) throw new Error(`Sign-in failed: ${session.error}`)
  return { ...user, cookie: session.cookie }
}

/** A request that seeding depends on. The body is never put in the error. */
async function seedRequest(
  path: string,
  cookie: string,
  request: AppRequest
): Promise<Record<string, unknown>> {
  const response = await appFetch(path, cookie, request)
  expect(response.ok, `seeding ${path}: ${response.status}`).toBe(true)
  return response.json() as Promise<Record<string, unknown>>
}

/** A key with every scope, made through the dashboard route. */
export async function createApiKey(
  login: Login
): Promise<{ id: string; plaintext: string }> {
  const body = await seedRequest('/api/account/api-keys', login.cookie, {
    method: 'POST',
    body: { name: 'integration', scopes: [...API_SCOPES] },
  })
  const { key, plaintext } = body as { key: { id: string }; plaintext: string }
  return { id: key.id, plaintext }
}

export async function createBusiness(): Promise<Business> {
  const login = await createLogin()
  return { ...login, apiKey: (await createApiKey(login)).plaintext }
}

export async function createInvitation(
  owner: Login
): Promise<{ id: string; token: string }> {
  const body = await seedRequest('/api/account/invitations', owner.cookie, {
    method: 'POST',
    body: { role: 'agent' },
  })
  const { invitation, token } = body as {
    invitation: { id: string }
    token: string
  }
  return { id: invitation.id, token }
}

/**
 * An address of its own, from the range kept for documentation: the redeem
 * route counts by address, and the tests redeem more often than a person.
 */
export const testIp = () => `203.0.113.${randomInt(1, 255)}`

/** A second login inside the owner's account, joined the way a person would. */
export async function addMember(owner: Login): Promise<Login> {
  const member = await createLogin()
  const { token } = await createInvitation(owner)
  await seedRequest(`/api/invitations/${token}/redeem`, member.cookie, {
    method: 'POST',
    ip: testIp(),
  })
  return { ...member, accountId: owner.accountId }
}

/** Inserts one row and returns its id. */
export async function insert(
  table: string,
  row: Record<string, unknown>
): Promise<string> {
  const { data, error } = await admin()
    .from(table)
    .insert(row)
    .select('id')
    .single()
  if (error) throw new Error(`Seeding ${table}: ${error.message}`)
  return data.id as string
}

/** The rows matching `column = value`, in a stable order. */
export async function rows(
  table: string,
  column: string,
  value: string
): Promise<Record<string, unknown>[]> {
  const { data, error } = await admin()
    .from(table)
    .select('*')
    .eq(column, value)
    .order('id')
  if (error) throw new Error(`Reading ${table}: ${error.message}`)
  return data as Record<string, unknown>[]
}

const fictionalPhone = (n: number) => `+155501001${String(n).padStart(2, '0')}`

/**
 * A fake WhatsApp connection, so that a route does not stop for want of one
 * before it reaches its ownership check. The token is not a Meta token, and
 * the status keeps the health check from calling Meta with it.
 */
export async function connectFakeWhatsApp(login: Login): Promise<void> {
  await insert('whatsapp_config', {
    account_id: login.accountId,
    user_id: login.id,
    phone_number_id: `999${randomInt(1e11, 1e12)}`,
    waba_id: `999${randomInt(1e11, 1e12)}`,
    access_token: encrypt('integration-test-not-a-meta-token'),
    status: 'disconnected',
  })
}

/** A contact, a tag and a conversation: what both businesses need. */
export async function seedInbox(login: Login, label: string, phone: number) {
  const owned = { account_id: login.accountId, user_id: login.id }
  const contact = await insert('contacts', {
    ...owned,
    phone: fictionalPhone(phone),
    name: `${label} contact`,
  })
  const tag = await insert('tags', { ...owned, name: `${label} tag` })
  const conversation = await insert('conversations', {
    ...owned,
    contact_id: contact,
  })
  return { contact, tag, conversation }
}

export async function seedAutomation(login: Login, label: string) {
  const automation = await insert('automations', {
    account_id: login.accountId,
    user_id: login.id,
    name: `${label} automation`,
    trigger_type: 'keyword_match',
    trigger_config: { keywords: ['integration'] },
    is_active: false,
  })
  const step = await insert('automation_steps', {
    automation_id: automation,
    step_type: 'send_message',
    step_config: { text: `${label} step` },
    position: 0,
  })
  return { automation, step }
}

/** One record of every kind that a route takes an id for. */
export async function seedEverything(owner: Login, label: string) {
  const owned = { account_id: owner.accountId, user_id: owner.id }
  const account = { account_id: owner.accountId }
  const inbox = await seedInbox(owner, label, 1)
  const automation = await seedAutomation(owner, label)
  const { error } = await admin()
    .from('contact_tags')
    .insert({ contact_id: inbox.contact, tag_id: inbox.tag })
  if (error) throw new Error(`Seeding contact_tags: ${error.message}`)

  const message = await insert('messages', {
    conversation_id: inbox.conversation,
    sender_type: 'customer',
    content_type: 'text',
    content_text: `${label} message`,
    message_id: `wamid.integration-${randomUUID()}`,
  })
  const quickReply = await insert('quick_replies', {
    ...owned,
    title: `${label} quick reply`,
    content_text: `${label} text`,
  })
  const flow = await insert('flows', {
    ...owned,
    name: `${label} flow`,
    trigger_type: 'manual',
  })
  await insert('flow_nodes', {
    flow_id: flow,
    node_key: 'start',
    node_type: 'start',
  })
  const flowRun = await insert('flow_runs', {
    ...owned,
    flow_id: flow,
    contact_id: inbox.contact,
    status: 'completed',
  })
  const broadcast = await insert('broadcasts', {
    ...owned,
    name: `${label} broadcast`,
    template_name: 'integration_template',
    status: 'sent',
    total_recipients: 1,
  })
  await insert('broadcast_recipients', {
    broadcast_id: broadcast,
    contact_id: inbox.contact,
    status: 'failed',
  })
  // Never submitted to Meta, so no route has a reason to call Meta about it.
  const template = await insert('message_templates', {
    ...owned,
    name: 'integration_template',
    category: 'Utility',
    language: 'en_US',
    body_text: `${label} template`,
    status: 'DRAFT',
  })
  const webhook = await insert('webhook_endpoints', {
    ...account,
    url: 'https://hooks.integration.invalid/events',
    secret: encrypt('integration-test-secret'),
    events: ['message.received'],
    is_active: false,
  })
  const document = await insert('ai_knowledge_documents', {
    ...account,
    title: `${label} document`,
    content: `${label} knowledge`,
  })
  await insert('ai_configs', {
    ...account,
    provider: 'openai',
    model: `${label}-model`,
    api_key: encrypt('integration-test-not-a-provider-key'),
    is_active: false,
  })
  await insert('ai_usage_log', {
    ...account,
    conversation_id: inbox.conversation,
    mode: 'draft',
    provider: 'openai',
    model: `${label}-model`,
    total_tokens: 777,
  })

  return {
    ...inbox,
    ...automation,
    message,
    quickReply,
    flow,
    flowRun,
    broadcast,
    template,
    webhook,
    document,
  }
}

export interface StoredFile {
  bucket: string
  path: string
}

async function store({ bucket, path }: StoredFile): Promise<void> {
  const { error } = await admin()
    .storage.from(bucket)
    .upload(path, Buffer.from('integration'), { contentType: 'image/png' })
  if (error) throw new Error(`Seeding ${bucket}: ${error.message}`)
}

/**
 * A small stored file in each kind of folder the media route serves. Each
 * path goes into `recorded` before its upload, so clean-up knows it even
 * when an upload fails.
 */
export async function uploadMedia(
  owner: { accountId: string; id: string },
  recorded: StoredFile[],
  upload: (file: StoredFile) => Promise<void> = store
): Promise<void> {
  const files = [
    { bucket: 'chat-media', path: `account-${owner.accountId}/integration.png` },
    { bucket: 'flow-media', path: `${owner.id}/integration.png` },
  ]
  for (const file of files) {
    recorded.push(file)
    await upload(file)
  }
}

export async function removeMedia(
  files: { bucket: string; path: string }[]
): Promise<void> {
  for (const { bucket, path } of files) {
    const { error } = await admin().storage.from(bucket).remove([path])
    if (error) throw new Error(`Could not remove ${bucket}/${path}: ${error.message}`)
  }
}
