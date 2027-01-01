import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { methodCalls, routeFiles } from '../../src/guards/route-methods'
import { appFetch, type AppRequest } from './helpers/app'
import {
  addMember,
  connectFakeWhatsApp,
  createApiKey,
  createBusiness,
  createInvitation,
  createLogin,
  removeMedia,
  rows,
  seedEverything,
  uploadMedia,
  type Business,
  type Login,
  type StoredFile,
} from './helpers/businesses'
import { admin, removeTestUsers } from './helpers/users'

// A suspended business cannot act through any route, keeps the actions that
// make it safer, and a cancelled one cannot read either. Setting it active
// again restores everything. The status is set directly on the test's own
// account.

let a: Business
let outsider: Login
let heir: Login
let removed: Login
let leaver: Login
let lateLeaver: Login
let lateRemoved: Login
let A: Awaited<ReturnType<typeof seedEverything>> & {
  spareKey: string
  invitation: string
  openInvite: string
  /** Kept for the cancelled account to revoke and delete. */
  lastKey: string
  lastInvitation: string
}
const media: StoredFile[] = []
const mediaId = `${Date.now()}7`

async function setStatus(status: 'active' | 'suspended' | 'cancelled') {
  const { error } = await admin()
    .from('accounts')
    .update({ status })
    .eq('id', a.accountId)
  if (error) throw new Error(`Setting the status: ${error.message}`)
}

beforeAll(async () => {
  a = await createBusiness()
  outsider = await createLogin()
  heir = await addMember(a)
  removed = await addMember(a)
  leaver = await addMember(a)
  lateLeaver = await addMember(a)
  lateRemoved = await addMember(a)
  await connectFakeWhatsApp(a)
  A = {
    ...(await seedEverything(a, 'states')),
    spareKey: (await createApiKey(a)).id,
    invitation: (await createInvitation(a)).id,
    openInvite: (await createInvitation(a)).token,
    lastKey: (await createApiKey(a)).id,
    lastInvitation: (await createInvitation(a)).id,
  }
  // Connected and active, so that only the account status can stop a call out.
  const config = await admin()
    .from('whatsapp_config')
    .update({ status: 'connected' })
    .eq('account_id', a.accountId)
  if (config.error) throw new Error(config.error.message)
  const hook = await admin()
    .from('webhook_endpoints')
    .update({ is_active: true })
    .eq('id', A.webhook)
  if (hook.error) throw new Error(hook.error.message)
  const message = await admin().from('messages').insert({
    conversation_id: A.conversation,
    sender_type: 'customer',
    content_type: 'image',
    media_url: `/api/whatsapp/media/${mediaId}`,
    message_id: `wamid.integration-${randomUUID()}`,
  })
  if (message.error) throw new Error(message.error.message)
  await uploadMedia(a, media)
  await setStatus('suspended')
}, 180_000)

afterAll(async () => {
  try {
    await removeMedia(media)
  } finally {
    await removeTestUsers()
  }
}, 180_000)

/** Every table a refused request could have changed. */
async function record() {
  const ownTables = [
    'profiles',
    'account_invitations',
    'api_keys',
    'ai_configs',
    'ai_knowledge_documents',
    'ai_usage_log',
    'automations',
    'flows',
    'flow_runs',
    'quick_replies',
    'contacts',
    'tags',
    'conversations',
    'broadcasts',
    'message_templates',
    'webhook_endpoints',
    'whatsapp_config',
  ]
  return {
    account: await rows('accounts', 'id', a.accountId),
    own: await Promise.all(
      ownTables.map(async (table) =>
        // A key's last use is noted when it authenticates, refused or not.
        (await rows(table, 'account_id', a.accountId)).map((row) => ({
          ...row,
          last_used_at: undefined,
        })),
      ),
    ),
    linked: [
      await rows('messages', 'conversation_id', A.conversation),
      await rows('contact_tags', 'contact_id', A.contact),
      await rows('automation_steps', 'automation_id', A.automation),
      await rows('flow_nodes', 'flow_id', A.flow),
      await rows('broadcast_recipients', 'broadcast_id', A.broadcast),
    ],
  }
}

interface Refused {
  /** The route file under src/app/api, and the method. */
  route: string
  path: string
  body?: unknown
  /** Sent with the API key instead of the session. */
  key?: boolean
}

/** Every route method that acts, each as a request that an owner could make. */
function writes(): Refused[] {
  const of = (route: string, path: string, body?: unknown): Refused => ({
    route,
    path: `/api/${path}`,
    body,
  })
  const keyed = (route: string, path: string, body?: unknown): Refused => ({
    ...of(route, path, body),
    key: true,
  })
  const flow = { name: 'changed', trigger_type: 'manual' }
  return [
    of('account/api-keys POST', 'account/api-keys', { name: 'no', scopes: [] }),
    of('account/invitations POST', 'account/invitations', { role: 'agent' }),
    of('account/members/[userId] PATCH', `account/members/${heir.id}`, { role: 'viewer' }),
    of('ai/autoreply/[conversationId] POST', `ai/autoreply/${A.conversation}`, { enabled: false }),
    of('ai/config POST', 'ai/config', { provider: 'openai', model: 'changed' }),
    of('ai/config DELETE', 'ai/config'),
    of('ai/draft POST', 'ai/draft', { conversation_id: A.conversation }),
    of('ai/knowledge POST', 'ai/knowledge', { title: 'no', content: 'no' }),
    of('ai/knowledge/[id] PATCH', `ai/knowledge/${A.document}`, { title: 'no' }),
    of('ai/knowledge/[id] DELETE', `ai/knowledge/${A.document}`),
    of('ai/knowledge/reindex POST', 'ai/knowledge/reindex', {}),
    of('ai/playground POST', 'ai/playground', { messages: [{ role: 'user', content: 'hi' }] }),
    of('ai/test POST', 'ai/test', { provider: 'openai', model: 'm', api_key: 'k' }),
    of('automations POST', 'automations', { name: 'no', trigger_type: 'keyword_match' }),
    of('automations/[id] PATCH', `automations/${A.automation}`, { name: 'changed' }),
    of('automations/[id] DELETE', `automations/${A.automation}`),
    of('automations/[id]/duplicate POST', `automations/${A.automation}/duplicate`, {}),
    of('automations/engine POST', 'automations/engine', { trigger_type: 'keyword_match' }),
    of('contacts/[id]/tags POST', `contacts/${A.contact}/tags`, { tag_id: A.tag }),
    of('contacts/[id]/tags DELETE', `contacts/${A.contact}/tags`, { tag_id: A.tag }),
    of('flows POST', 'flows', flow),
    of('flows/[id] PUT', `flows/${A.flow}`, flow),
    of('flows/[id] DELETE', `flows/${A.flow}`),
    of('flows/[id]/activate POST', `flows/${A.flow}/activate`, { status: 'archived' }),
    of('quick-replies POST', 'quick-replies', { title: 'no', content_text: 'no' }),
    of('quick-replies/[id] PATCH', `quick-replies/${A.quickReply}`, { title: 'no' }),
    of('quick-replies/[id] DELETE', `quick-replies/${A.quickReply}`),
    of('whatsapp/broadcast POST', 'whatsapp/broadcast', {
      phone_numbers: ['+15550100199'],
      template_name: 'integration_template',
    }),
    of('whatsapp/broadcast/[id]/resume POST', `whatsapp/broadcast/${A.broadcast}/resume`, {}),
    of('whatsapp/config POST', 'whatsapp/config', {
      phone_number_id: '999000000001',
      access_token: 'integration-test-not-a-meta-token',
    }),
    of('whatsapp/config DELETE', 'whatsapp/config'),
    of('whatsapp/config/verify-registration GET', 'whatsapp/config/verify-registration'),
    of('whatsapp/health GET', 'whatsapp/health'),
    of('whatsapp/react POST', 'whatsapp/react', { message_id: A.message, emoji: 'x' }),
    of('whatsapp/send POST', 'whatsapp/send', {
      conversation_id: A.conversation,
      message_type: 'text',
      content_text: 'no',
    }),
    of('whatsapp/templates/[id] PATCH', `whatsapp/templates/${A.template}`, {}),
    of('whatsapp/templates/[id] DELETE', `whatsapp/templates/${A.template}`),
    of('whatsapp/templates/submit POST', 'whatsapp/templates/submit', {}),
    of('whatsapp/templates/sync POST', 'whatsapp/templates/sync', {}),
    keyed('v1/broadcasts POST', 'v1/broadcasts', {}),
    keyed('v1/contacts POST', 'v1/contacts', { phone: '+15550100188' }),
    keyed('v1/contacts/[id] PATCH', `v1/contacts/${A.contact}`, { name: 'changed' }),
    keyed('v1/messages POST', 'v1/messages', { to: '+15550100101', type: 'text', text: 'no' }),
    keyed('v1/webhooks POST', 'v1/webhooks', {
      url: 'https://hooks.integration.invalid/more',
      events: ['message.received'],
    }),
    keyed('v1/webhooks/[id] PATCH', `v1/webhooks/${A.webhook}`, { is_active: true }),
    keyed('v1/webhooks/[id] PATCH', `v1/webhooks/${A.webhook}`, {
      is_active: false,
      url: 'https://hooks.integration.invalid/moved',
    }),
  ]
}

/** Writing methods that are meant to work while suspended, or are not a person's. */
const NOT_REFUSED = [
  'account/api-keys/[id] DELETE',
  'account/invitations/[id] DELETE',
  'account/members/[userId] DELETE',
  'account/leave POST',
  'account/transfer-ownership POST',
  'account PATCH',
  'invitations/[token]/redeem POST',
  'v1/webhooks/[id] DELETE',
  'whatsapp/webhook POST',
]

interface Answer {
  status: number
  code: unknown
}

async function answer(
  path: string,
  login: Login,
  request: AppRequest = {},
): Promise<Answer> {
  const response = await appFetch(path, request.apiKey ? undefined : login.cookie, request)
  const body = (await response.json().catch(() => ({}))) as {
    code?: unknown
    error?: { code?: unknown }
  }
  return { status: response.status, code: body.code ?? body.error?.code }
}

const REFUSED = (code: string) => ({ status: 403, code })
const OK = { status: 200, code: undefined }

describe('a suspended account', () => {
  it('is refused on every acting route, and nothing changes', async () => {
    const before = await record()
    const got: Record<string, Answer> = {}
    const wanted: Record<string, Answer> = {}
    for (const [index, { route, path, body, key }] of writes().entries()) {
      const method = route.slice(route.lastIndexOf(' ') + 1)
      const name = `${index} ${route}`
      got[name] = await answer(path, a, {
        method,
        body,
        apiKey: key ? a.apiKey : undefined,
      })
      wanted[name] = REFUSED('account_suspended')
    }

    expect(got).toEqual(wanted)
    expect(await record()).toEqual(before)
  }, 180_000)

  it('has every writing route covered here or named as allowed', () => {
    const covered = new Set([...writes().map((w) => w.route), ...NOT_REFUSED])
    const missing: string[] = []
    for (const [path, source] of routeFiles()) {
      for (const method of methodCalls(path, source).keys()) {
        const name = `${path.replace(/\/route\.ts$/, '')} ${method}`
        if (method !== 'GET' && !covered.has(name)) missing.push(name)
      }
    }

    expect(missing).toEqual([])
  })

  it('cannot take in a new member', async () => {
    const got = await answer(`/api/invitations/${A.openInvite}/redeem`, outsider, {
      method: 'POST',
    })

    expect(got).toEqual(REFUSED('account_suspended'))
  })

  it('can still be made safer', async () => {
    const del = { method: 'DELETE' }
    expect(await answer(`/api/account/api-keys/${A.spareKey}`, a, del)).toEqual(OK)
    expect(await answer(`/api/account/invitations/${A.invitation}`, a, del)).toEqual(OK)
    expect(
      await answer('/api/account', a, { method: 'PATCH', body: { name: 'Suspended name' } }),
    ).toEqual(OK)
    const transfer = (to: Login) => ({
      method: 'POST',
      body: { newOwnerUserId: to.id },
    })
    expect(await answer('/api/account/transfer-ownership', a, transfer(heir))).toEqual(OK)
    expect(await answer('/api/account/transfer-ownership', heir, transfer(a))).toEqual(OK)
    expect(await answer(`/api/account/members/${removed.id}`, a, del)).toEqual(OK)
    expect(await answer('/api/account/leave', leaver, { method: 'POST' })).toEqual(OK)
  })

  it('can still stop a webhook through the public API', async () => {
    const path = `/api/v1/webhooks/${A.webhook}`
    const apiKey = a.apiKey
    expect(await answer('/api/v1/webhooks', a, { apiKey })).toEqual(OK)
    expect(await answer(path, a, { apiKey })).toEqual(OK)
    expect(
      await answer(path, a, { apiKey, method: 'PATCH', body: { is_active: false } }),
    ).toEqual(OK)
    expect((await rows('webhook_endpoints', 'id', A.webhook))[0]).toMatchObject({
      is_active: false,
    })
    expect(await answer(path, a, { apiKey, method: 'DELETE' })).toEqual(OK)
    expect(await rows('webhook_endpoints', 'id', A.webhook)).toEqual([])
  })
})

describe('a cancelled account', () => {
  beforeAll(async () => {
    await setStatus('cancelled')
  })

  it('cannot read what is read with the service role', async () => {
    const file = `/api/media/${media[0].bucket}/${media[0].path}`
    const got: Record<string, Answer> = {}
    const wanted: Record<string, Answer> = {}
    for (const path of [
      file,
      `/api/whatsapp/media/${mediaId}`,
      '/api/whatsapp/config',
      '/api/ai/config',
    ]) {
      got[path] = await answer(path, a)
      wanted[path] = REFUSED('account_cancelled')
    }
    for (const path of [file, '/api/v1/webhooks']) {
      got[`key ${path}`] = await answer(path, a, { apiKey: a.apiKey })
      wanted[`key ${path}`] = REFUSED('account_cancelled')
    }

    expect(got).toEqual(wanted)
  })

  it('can still have an API key revoked', async () => {
    const got = await answer(`/api/account/api-keys/${A.lastKey}`, a, { method: 'DELETE' })

    expect(got).toEqual(OK)
    expect((await rows('api_keys', 'id', A.lastKey))[0].revoked_at).not.toBeNull()
  })

  it('can still have an invitation deleted', async () => {
    const got = await answer(`/api/account/invitations/${A.lastInvitation}`, a, {
      method: 'DELETE',
    })

    expect(got).toEqual(OK)
    expect(await rows('account_invitations', 'id', A.lastInvitation)).toEqual([])
  })

  it('can still be left, handed over and have people removed', async () => {
    expect(
      await answer('/api/account', a, { method: 'PATCH', body: { name: 'Cancelled name' } }),
    ).toEqual(OK)
    expect(
      await answer(`/api/account/members/${lateRemoved.id}`, a, { method: 'DELETE' }),
    ).toEqual(OK)
    expect(await answer('/api/account/leave', lateLeaver, { method: 'POST' })).toEqual(OK)
    const transfer = (to: Login) => ({ method: 'POST', body: { newOwnerUserId: to.id } })
    expect(await answer('/api/account/transfer-ownership', a, transfer(heir))).toEqual(OK)
    expect(await answer('/api/account/transfer-ownership', heir, transfer(a))).toEqual(OK)
  })
})

describe('an account set active again', () => {
  beforeAll(async () => {
    await setStatus('active')
  })

  it('can write again through the dashboard and the public API', async () => {
    const post = (body: unknown) => ({ method: 'POST', body })
    const created = async (path: string, request: AppRequest) =>
      (await answer(path, a, request)).status

    expect(
      await created('/api/quick-replies', post({ title: 'again', content_text: 'again' })),
    ).toBe(201)
    expect(await created('/api/account/api-keys', post({ name: 'again', scopes: [] }))).toBe(201)
    expect(
      await created('/api/v1/contacts', {
        ...post({ phone: '+15550100177' }),
        apiKey: a.apiKey,
      }),
    ).toBe(201)
    expect(
      await answer(`/api/invitations/${A.openInvite}/redeem`, outsider, { method: 'POST' }),
    ).toEqual(OK)
  })
})
