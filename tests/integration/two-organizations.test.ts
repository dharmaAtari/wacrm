import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appFetch } from './helpers/app'
import {
  addMember,
  connectFakeWhatsApp,
  createApiKey,
  createBusiness,
  createInvitation,
  insert,
  removeMedia,
  rows,
  seedAutomation,
  seedEverything,
  seedInbox,
  uploadMedia,
  type Business,
  type Login,
  type StoredFile,
} from './helpers/businesses'
import { removeTestUsers } from './helpers/users'

// One business must never reach another's records through the app's routes
// (AGENTS.md, hard rule 1). A and B are two businesses. B asks for A's
// records and is refused; then A makes the same request and it works, which
// shows the refusal came from the ownership check and not from a bad request.

let a: Business
let b: Business
let member: Login
let A: Awaited<ReturnType<typeof seedEverything>> & {
  apiKeyId: string
  invitation: string
}
let B: Awaited<ReturnType<typeof seedInbox>> &
  Awaited<ReturnType<typeof seedAutomation>>
const media: StoredFile[] = []
// Meta's media ids for a file a customer sent A, and for one that B has only
// claimed on a message of its own.
const inboundMediaId = `${Date.now()}1`
const claimedMediaId = `${Date.now()}2`

beforeAll(async () => {
  a = await createBusiness()
  b = await createBusiness()
  member = await addMember(a)
  await connectFakeWhatsApp(b)

  A = {
    ...(await seedEverything(a, 'alpha-secret')),
    apiKeyId: (await createApiKey(a)).id,
    invitation: (await createInvitation(a)).id,
  }
  B = {
    ...(await seedInbox(b, 'bravo', 2)),
    ...(await seedAutomation(b, 'bravo')),
  }
  await uploadMedia(a, media)

  const inbound = (conversation: string, sender: string, id: string) =>
    insert('messages', {
      conversation_id: conversation,
      sender_type: sender,
      content_type: 'image',
      media_url: `/api/whatsapp/media/${id}`,
      message_id: `wamid.integration-${randomUUID()}`,
    })
  await inbound(A.conversation, 'customer', inboundMediaId)
  await inbound(A.conversation, 'customer', claimedMediaId)
  await inbound(B.conversation, 'agent', claimedMediaId)
}, 180_000)

afterAll(async () => {
  try {
    await removeMedia(media)
  } finally {
    await removeTestUsers()
  }
}, 120_000)

interface Sent {
  path: string
  body?: unknown
}

interface Case {
  /** The route file's folder under src/app/api. */
  route: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The body field that carries the other business's id. */
  field?: string
  label?: string
  auth?: 'key'
  /** B's request, holding A's id. */
  asB: () => Sent
  /** A's records (and B's, where B names its own too): unchanged by B. */
  record: () => Promise<unknown>
  /** A's own version of the request. Absent when the route reaches Meta. */
  asA?: () => Sent
  /** What A gets, when it is not 2xx. */
  controlStatus?: number
  /** Puts back what A's request changed and a later case needs. */
  restore?: () => Promise<void>
}

/** A request that is the same whoever sends it. */
function both(send: () => Sent) {
  return { asB: send, asA: send }
}

const one = (table: string, id: () => string) => () => rows(table, 'id', id())

const automationRecord = async () => [
  await rows('automations', 'account_id', a.accountId),
  await rows('automation_steps', 'automation_id', A.automation),
  await rows('automations', 'account_id', b.accountId),
  await rows('automation_steps', 'automation_id', B.automation),
]

const flowRecord = async () => [
  await rows('flows', 'id', A.flow),
  await rows('flow_nodes', 'flow_id', A.flow),
  await rows('flow_runs', 'flow_id', A.flow),
]

const tagRecord = async () => [
  await rows('contact_tags', 'contact_id', A.contact),
  await rows('contact_tags', 'contact_id', B.contact),
]

const messageRecord = async () => [
  await rows('messages', 'conversation_id', A.conversation),
  await rows('conversations', 'id', A.conversation),
  await rows('message_reactions', 'message_id', A.message),
]

const teamRecord = async () => [
  await rows('accounts', 'id', a.accountId),
  await rows('profiles', 'account_id', a.accountId),
]

const step = (id: string) => [
  { id, step_type: 'send_message', step_config: { text: 'integration' } },
]

/** Id-taking methods, in an order where A's deletes come after its reads. */
const CASES: Case[] = [
  // ---- inbox
  {
    route: 'ai/autoreply/[conversationId]',
    method: 'POST',
    ...both(() => ({
      path: `/api/ai/autoreply/${A.conversation}`,
      body: { paused: true },
    })),
    record: one('conversations', () => A.conversation),
  },
  {
    // A's request would call the AI provider.
    route: 'ai/draft',
    method: 'POST',
    field: 'conversation_id',
    asB: () => ({
      path: '/api/ai/draft',
      body: { conversation_id: A.conversation },
    }),
    record: messageRecord,
  },
  {
    route: 'whatsapp/send',
    method: 'POST',
    field: 'conversation_id',
    asB: () => ({
      path: '/api/whatsapp/send',
      body: {
        conversation_id: A.conversation,
        message_type: 'text',
        content_text: 'integration',
      },
    }),
    record: messageRecord,
  },
  {
    route: 'whatsapp/send',
    method: 'POST',
    field: 'contact_id',
    asB: () => ({
      path: '/api/whatsapp/send',
      body: {
        contact_id: A.contact,
        message_type: 'text',
        content_text: 'integration',
      },
    }),
    record: async () => [
      await rows('conversations', 'contact_id', A.contact),
      await messageRecord(),
    ],
  },
  {
    route: 'whatsapp/send',
    method: 'POST',
    field: 'reply_to_message_id',
    asB: () => ({
      path: '/api/whatsapp/send',
      body: {
        conversation_id: B.conversation,
        message_type: 'text',
        content_text: 'integration',
        reply_to_message_id: A.message,
      },
    }),
    record: async () => [
      await messageRecord(),
      await rows('messages', 'conversation_id', B.conversation),
    ],
  },
  {
    route: 'v1/messages',
    method: 'POST',
    field: 'reply_to_message_id',
    auth: 'key',
    asB: () => ({
      path: '/api/v1/messages',
      body: {
        to: '+15550100142',
        text: 'integration',
        reply_to_message_id: A.message,
      },
    }),
    record: messageRecord,
  },
  {
    route: 'whatsapp/react',
    method: 'POST',
    field: 'message_id',
    asB: () => ({
      path: '/api/whatsapp/react',
      body: { message_id: A.message, emoji: '👍' },
    }),
    record: messageRecord,
  },

  // ---- contact tags: each id on its own must be enough to refuse
  {
    route: 'contacts/[id]/tags',
    method: 'DELETE',
    field: 'tag_id',
    label: "B's contact, A's tag",
    asB: () => ({
      path: `/api/contacts/${B.contact}/tags`,
      body: { tag_id: A.tag },
    }),
    record: tagRecord,
  },
  {
    route: 'contacts/[id]/tags',
    method: 'DELETE',
    label: "A's contact, B's tag",
    asB: () => ({
      path: `/api/contacts/${A.contact}/tags`,
      body: { tag_id: B.tag },
    }),
    record: tagRecord,
  },
  {
    route: 'contacts/[id]/tags',
    method: 'DELETE',
    field: 'tag_id',
    label: "A's contact and tag",
    ...both(() => ({
      path: `/api/contacts/${A.contact}/tags`,
      body: { tag_id: A.tag },
    })),
    record: tagRecord,
  },

  {
    route: 'contacts/[id]/tags',
    method: 'POST',
    field: 'tag_id',
    label: "A's contact and tag",
    ...both(() => ({
      path: `/api/contacts/${A.contact}/tags`,
      body: { tag_id: A.tag },
    })),
    record: tagRecord,
  },
  {
    route: 'contacts/[id]/tags',
    method: 'POST',
    field: 'tag_id',
    label: "B's contact, A's tag",
    asB: () => ({
      path: `/api/contacts/${B.contact}/tags`,
      body: { tag_id: A.tag },
    }),
    record: tagRecord,
  },
  {
    route: 'contacts/[id]/tags',
    method: 'POST',
    label: "A's contact, B's tag",
    asB: () => ({
      path: `/api/contacts/${A.contact}/tags`,
      body: { tag_id: B.tag },
    }),
    record: tagRecord,
  },
  // ---- public API
  {
    route: 'v1/contacts/[id]',
    method: 'GET',
    auth: 'key',
    ...both(() => ({ path: `/api/v1/contacts/${A.contact}` })),
    record: one('contacts', () => A.contact),
  },
  {
    route: 'v1/contacts/[id]',
    method: 'PATCH',
    auth: 'key',
    ...both(() => ({
      path: `/api/v1/contacts/${A.contact}`,
      body: { company: 'integration' },
    })),
    record: one('contacts', () => A.contact),
  },
  {
    route: 'v1/conversations/[id]',
    method: 'GET',
    auth: 'key',
    ...both(() => ({ path: `/api/v1/conversations/${A.conversation}` })),
    record: one('conversations', () => A.conversation),
  },
  {
    route: 'v1/conversations/[id]/messages',
    method: 'GET',
    auth: 'key',
    ...both(() => ({
      path: `/api/v1/conversations/${A.conversation}/messages`,
    })),
    record: messageRecord,
  },
  {
    route: 'v1/broadcasts/[id]',
    method: 'GET',
    auth: 'key',
    ...both(() => ({ path: `/api/v1/broadcasts/${A.broadcast}` })),
    record: one('broadcasts', () => A.broadcast),
  },
  {
    route: 'v1/webhooks/[id]',
    method: 'GET',
    auth: 'key',
    ...both(() => ({ path: `/api/v1/webhooks/${A.webhook}` })),
    record: one('webhook_endpoints', () => A.webhook),
  },
  {
    route: 'v1/webhooks/[id]',
    method: 'PATCH',
    auth: 'key',
    ...both(() => ({
      path: `/api/v1/webhooks/${A.webhook}`,
      body: { events: ['conversation.created'] },
    })),
    record: one('webhook_endpoints', () => A.webhook),
  },
  {
    route: 'v1/webhooks/[id]',
    method: 'DELETE',
    auth: 'key',
    ...both(() => ({ path: `/api/v1/webhooks/${A.webhook}` })),
    record: one('webhook_endpoints', () => A.webhook),
  },

  // ---- broadcasts and templates
  {
    // A's request would send through Meta.
    route: 'whatsapp/broadcast/[id]/resume',
    method: 'POST',
    asB: () => ({
      path: `/api/whatsapp/broadcast/${A.broadcast}/resume`,
      body: { scope: 'all' },
    }),
    record: async () => [
      await rows('broadcasts', 'id', A.broadcast),
      await rows('broadcast_recipients', 'broadcast_id', A.broadcast),
    ],
  },
  {
    // No control: A's template was never submitted, so A gets 400, and a
    // submitted one would be edited at Meta.
    route: 'whatsapp/templates/[id]',
    method: 'PATCH',
    asB: () => ({
      path: `/api/whatsapp/templates/${A.template}`,
      body: {
        name: 'integration_template',
        category: 'Utility',
        language: 'en_US',
        body_text: 'changed',
      },
    }),
    record: one('message_templates', () => A.template),
  },
  {
    // With no meta_template_id the delete stays in the database.
    route: 'whatsapp/templates/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/whatsapp/templates/${A.template}` })),
    record: one('message_templates', () => A.template),
  },

  // ---- quick replies
  {
    route: 'quick-replies/[id]',
    method: 'PATCH',
    ...both(() => ({
      path: `/api/quick-replies/${A.quickReply}`,
      body: { title: 'renamed' },
    })),
    record: one('quick_replies', () => A.quickReply),
  },
  {
    route: 'quick-replies/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/quick-replies/${A.quickReply}` })),
    record: one('quick_replies', () => A.quickReply),
  },

  // ---- knowledge base
  {
    route: 'ai/knowledge/[id]',
    method: 'GET',
    ...both(() => ({ path: `/api/ai/knowledge/${A.document}` })),
    record: one('ai_knowledge_documents', () => A.document),
  },
  {
    route: 'ai/knowledge/[id]',
    method: 'PATCH',
    ...both(() => ({
      path: `/api/ai/knowledge/${A.document}`,
      body: { title: 'renamed' },
    })),
    record: one('ai_knowledge_documents', () => A.document),
  },
  {
    route: 'ai/knowledge/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/ai/knowledge/${A.document}` })),
    record: one('ai_knowledge_documents', () => A.document),
  },
  {
    // Provider and model are the ones A has saved and no api_key is sent, so
    // the route neither validates a key with the provider nor embeds anything.
    route: 'ai/config',
    method: 'POST',
    field: 'handoff_agent_id',
    ...both(() => ({
      path: '/api/ai/config',
      body: {
        provider: 'openai',
        model: 'alpha-secret-model',
        handoff_agent_id: member.id,
      },
    })),
    record: async () => [
      await rows('ai_configs', 'account_id', a.accountId),
      await rows('ai_configs', 'account_id', b.accountId),
    ],
  },

  // ---- automations
  {
    route: 'automations',
    method: 'POST',
    field: 'steps[].id',
    asB: () => ({
      path: '/api/automations',
      body: {
        name: 'integration',
        trigger_type: 'keyword_match',
        steps: step(A.step),
      },
    }),
    record: automationRecord,
    // A new automation takes new step ids, so A's version uses an unused one.
    asA: () => ({
      path: '/api/automations',
      body: {
        name: 'integration',
        trigger_type: 'keyword_match',
        steps: step(randomUUID()),
      },
    }),
  },
  {
    route: 'automations/[id]',
    method: 'PATCH',
    field: 'steps[].id',
    label: "A's step id in B's automation",
    asB: () => ({
      path: `/api/automations/${B.automation}`,
      body: { name: 'integration', steps: step(A.step) },
    }),
    record: automationRecord,
  },
  {
    route: 'automations/[id]',
    method: 'GET',
    ...both(() => ({ path: `/api/automations/${A.automation}` })),
    record: automationRecord,
  },
  {
    route: 'automations/[id]',
    method: 'PATCH',
    ...both(() => ({
      path: `/api/automations/${A.automation}`,
      body: { name: 'renamed', steps: step(A.step) },
    })),
    record: automationRecord,
  },
  {
    route: 'automations/[id]/duplicate',
    method: 'POST',
    ...both(() => ({ path: `/api/automations/${A.automation}/duplicate` })),
    record: automationRecord,
  },
  {
    route: 'automations/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/automations/${A.automation}` })),
    record: automationRecord,
  },

  // ---- flows
  {
    route: 'flows/[id]',
    method: 'GET',
    ...both(() => ({ path: `/api/flows/${A.flow}` })),
    record: flowRecord,
  },
  {
    route: 'flows/[id]/runs',
    method: 'GET',
    ...both(() => ({ path: `/api/flows/${A.flow}/runs` })),
    record: flowRecord,
  },
  {
    route: 'flows/[id]',
    method: 'PUT',
    ...both(() => ({
      path: `/api/flows/${A.flow}`,
      body: { name: 'renamed' },
    })),
    record: flowRecord,
  },
  {
    route: 'flows/[id]/activate',
    method: 'POST',
    ...both(() => ({
      path: `/api/flows/${A.flow}/activate`,
      body: { status: 'archived' },
    })),
    record: flowRecord,
  },
  {
    route: 'flows/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/flows/${A.flow}` })),
    record: flowRecord,
  },

  // ---- stored files
  {
    route: 'media/[bucket]/[...path]',
    method: 'GET',
    label: "A's account folder",
    ...both(() => ({ path: `/api/media/${media[0].bucket}/${media[0].path}` })),
    record: async () => null,
    controlStatus: 302,
  },
  {
    route: 'media/[bucket]/[...path]',
    method: 'GET',
    label: "A's login folder, with an API key",
    auth: 'key',
    ...both(() => ({ path: `/api/media/${media[1].bucket}/${media[1].path}` })),
    record: async () => null,
    controlStatus: 302,
  },

  // ---- WhatsApp media. A has no WhatsApp connection, so its own request stops
  // at 400, after the ownership check and before Meta.
  {
    route: 'whatsapp/media/[mediaId]',
    method: 'GET',
    label: 'a file a customer sent A',
    ...both(() => ({ path: `/api/whatsapp/media/${inboundMediaId}` })),
    record: async () => null,
    controlStatus: 400,
  },
  {
    route: 'whatsapp/media/[mediaId]',
    method: 'GET',
    label: "A's id on a message B wrote itself",
    ...both(() => ({ path: `/api/whatsapp/media/${claimedMediaId}` })),
    record: async () => null,
    controlStatus: 400,
  },

  // ---- the account itself; the member's removal comes last
  {
    route: 'account/api-keys/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/account/api-keys/${A.apiKeyId}` })),
    record: one('api_keys', () => A.apiKeyId),
  },
  {
    route: 'account/invitations/[id]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/account/invitations/${A.invitation}` })),
    record: one('account_invitations', () => A.invitation),
  },
  {
    route: 'account/transfer-ownership',
    method: 'POST',
    field: 'newOwnerUserId',
    ...both(() => ({
      path: '/api/account/transfer-ownership',
      body: { newOwnerUserId: member.id },
    })),
    record: teamRecord,
    restore: async () => {
      const response = await appFetch(
        '/api/account/transfer-ownership',
        member.cookie,
        { method: 'POST', body: { newOwnerUserId: a.id } }
      )
      expect(response.status).toBe(200)
    },
  },
  {
    route: 'account/members/[userId]',
    method: 'PATCH',
    ...both(() => ({
      path: `/api/account/members/${member.id}`,
      body: { role: 'viewer' },
    })),
    record: teamRecord,
  },
  {
    route: 'account/members/[userId]',
    method: 'DELETE',
    ...both(() => ({ path: `/api/account/members/${member.id}` })),
    record: teamRecord,
  },
]

/** The body ids of each method that has any, read from the route files. */
const BODY_IDS: Record<string, string[]> = {
  'account/transfer-ownership POST': ['newOwnerUserId'],
  'ai/config POST': ['handoff_agent_id'],
  'ai/draft POST': ['conversation_id'],
  'automations POST': ['steps[].id'],
  'automations/[id] PATCH': ['steps[].id'],
  'contacts/[id]/tags POST': ['tag_id'],
  'contacts/[id]/tags DELETE': ['tag_id'],
  'v1/messages POST': ['reply_to_message_id'],
  'whatsapp/react POST': ['message_id'],
  'whatsapp/send POST': [
    'conversation_id',
    'contact_id',
    'reply_to_message_id',
  ],
}

/** Methods that read a body holding no id of a record of ours. */
const NO_BODY_IDS: Record<string, string> = {
  'account PATCH': 'name only',
  'account/api-keys POST': 'name, scopes, expiry',
  'account/invitations POST': 'role, label, expiry',
  'ai/knowledge POST': 'title and content',
  'ai/playground POST': 'a typed transcript',
  'ai/test POST': 'provider, model, key',
  'flows POST': 'name, trigger and a built-in template slug',
  'quick-replies POST': 'title and message; button ids are not records',
  'v1/broadcasts POST': 'template name and phone numbers',
  'v1/contacts POST': 'contact fields and tag names',
  'v1/webhooks POST': 'url and event names',
  'whatsapp/broadcast POST': 'template name and phone numbers',
  'whatsapp/config POST': "Meta's ids and a token, not records of ours",
  'whatsapp/templates/submit POST': 'template content',
  'account/members/[userId] PATCH': 'role only',
  'ai/autoreply/[conversationId] POST': 'paused and assign_to_me flags',
  'ai/knowledge/[id] PATCH': 'title and content',
  'flows/[id] PUT': 'no record id outside stored config; see STORED_IDS',
  'flows/[id]/activate POST': 'status only',
  'quick-replies/[id] PATCH':
    'title and message; button ids are not records',
  'v1/contacts/[id] PATCH': 'contact fields and tag names',
  'v1/webhooks/[id] PATCH': 'url, event names and on/off',
  'whatsapp/broadcast/[id]/resume POST': 'scope only',
  'whatsapp/templates/[id] PATCH': 'template content',
}

/**
 * Ids inside stored configuration. The route saves them without looking them
 * up, so it answers 2xx for a foreign one. What uses them later is held to
 * the account: the assignee and deal-pipeline triggers in the database, and
 * the account filters on tags and custom fields in both engines.
 */
const STORED_IDS: Record<string, string> = {
  'automations POST':
    'trigger_config.tag_id; steps[].step_config: tag, agent, pipeline, stage, field',
  'automations/[id] PATCH': 'trigger_config and steps[].step_config: the same',
  'flows/[id] PUT': 'nodes[].config: tag_id, subject_key, assign_to',
}

/** Id-taking methods that are not called, and why. */
const SKIP: Record<string, string> = {
  'automations/engine POST':
    'Never called: it runs automations and can send real messages.',
  'whatsapp/webhook POST':
    'Never called: it acts on every account; Meta signs what it receives.',
  'invitations/[token]/peek GET':
    'The token is a secret given to the person invited, not a record id.',
  'invitations/[token]/redeem POST':
    'The token is a secret given to the person invited, not a record id.',
}

/** Lists, with their filters that name a record. */
const LISTS: {
  route: string
  auth?: 'key'
  query?: () => string
  /** Proof that A's own list is not empty; defaults to A holding an A id. */
  aSees?: (text: string) => boolean
}[] = [
  { route: 'account', aSees: (text) => text.includes(a.accountId) },
  { route: 'account/api-keys' },
  { route: 'account/invitations' },
  { route: 'account/members' },
  { route: 'ai/config', aSees: (text) => text.includes('alpha-secret-model') },
  { route: 'ai/knowledge' },
  { route: 'ai/usage', aSees: (text) => text.includes('alpha-secret-model') },
  { route: 'automations' },
  { route: 'flows' },
  { route: 'quick-replies' },
  { route: 'v1/contacts', auth: 'key' },
  { route: 'v1/contacts', auth: 'key', query: () => '?search=alpha-secret' },
  { route: 'v1/contacts', auth: 'key', query: () => `?tag=${A.tag}` },
  { route: 'v1/conversations', auth: 'key' },
  {
    route: 'v1/conversations',
    auth: 'key',
    query: () => `?contact_id=${A.contact}`,
  },
  { route: 'v1/webhooks', auth: 'key' },
]

/** GET methods that list no records of ours, or cannot be called. */
const NOT_LISTS: Record<string, string> = {
  'automations/cron': 'Never called: it acts on every account.',
  'flows/cron': 'Never called: it acts on every account.',
  'whatsapp/webhook': "Never called: Meta's subscription check.",
  'flows/templates': 'Built-in templates, the same for everyone.',
  health: 'Status and version only.',
  'account/state':
    "The caller's own account status, plan and limits; no record ids.",
  'v1/me': "The key's own account; checked with the other lists.",
  'whatsapp/config': 'Calls Meta.',
  'whatsapp/config/verify-registration': 'Calls Meta.',
  'whatsapp/health':
    "The caller's own number only, no record ids; calls Meta when connected.",
}

function send(who: () => Business, auth: 'key' | undefined, method: string) {
  return (sent: Sent) =>
    appFetch(sent.path, auth === 'key' ? undefined : who().cookie, {
      method,
      body: sent.body,
      apiKey: auth === 'key' ? who().apiKey : undefined,
    })
}

const caseName = (c: Case) =>
  [`${c.method} ${c.route}`, c.field, c.label].filter(Boolean).join(', ')

// Lists go first, while everything seeded for A is still there.
describe("business B's lists", () => {
  const aIds = () => [a.accountId, a.id, member.id, ...Object.values(A)]

  it.each(LISTS.map((l) => [`${l.route} ${l.query ? 'filtered' : ''}`, l] as const))(
    '%s holds nothing of A',
    async (_, list) => {
      const path = `/api/${list.route}${list.query?.() ?? ''}`

      const forB = await send(() => b, list.auth, 'GET')({ path })
      const bText = await forB.text()
      expect(forB.status).toBe(200)
      expect(aIds().filter((id) => bText.includes(id))).toEqual([])
      expect(bText.includes('alpha-secret'), "B was shown A's data").toBe(false)

      const forA = await send(() => a, list.auth, 'GET')({ path })
      const aText = await forA.text()
      expect(forA.status).toBe(200)
      const sees =
        list.aSees ?? ((text: string) => aIds().some((id) => text.includes(id)))
      expect(sees(aText), `A's own list is empty: ${path}`).toBe(true)
    }
  )

  it("v1/me names B's account only", async () => {
    const response = await send(() => b, 'key', 'GET')({ path: '/api/v1/me' })

    expect(response.status).toBe(200)
    const { data } = (await response.json()) as {
      data: { account: { id: string } }
    }
    expect(data.account.id).toBe(b.accountId)
  })
})

describe("business B asking for business A's records", () => {
  it.each(CASES.map((c) => [caseName(c), c] as const))('%s', async (_, c) => {
    const before = await c.record()

    const refused = await send(() => b, c.auth, c.method)(c.asB())
    const answer = await refused.text()

    expect([403, 404], `B got ${refused.status}`).toContain(refused.status)
    expect(answer.includes('alpha-secret'), "B was shown A's data").toBe(false)
    expect(await c.record()).toEqual(before)

    if (!c.asA) return
    const allowed = await send(() => a, c.auth, c.method)(c.asA())
    if (c.controlStatus) expect(allowed.status).toBe(c.controlStatus)
    else expect(allowed.ok, `A got ${allowed.status}`).toBe(true)
    await c.restore?.()
  })
})

// ---- every id-taking method is called or skipped with a reason --------

const API_DIR = fileURLToPath(new URL('../../src/app/api', import.meta.url))

const METHOD =
  /^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/gm
const READS_BODY =
  /request\.(?:json|text|formData|arrayBuffer)\(|readTagId\(|readTemplatePayload\(/

function routeMethods() {
  const files = readdirSync(API_DIR, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('/route.ts'))

  return files.flatMap((file) => {
    const route = file.slice(0, -'/route.ts'.length)
    const source = readFileSync(join(API_DIR, file), 'utf8')
    const found = [...source.matchAll(METHOD)]
    return found.map((match, i) => ({
      route,
      method: match[1],
      key: `${route} ${match[1]}`,
      dynamic: route.includes('['),
      readsBody: READS_BODY.test(source.slice(match.index, found[i + 1]?.index)),
    }))
  })
}

describe('route coverage', () => {
  const methods = routeMethods()
  const keys = methods.map((m) => m.key)
  const called = new Set(CASES.map((c) => `${c.route} ${c.method}`))

  it('reads the route files', () => {
    expect(keys.length).toBeGreaterThan(60)
    expect(keys).toContain('v1/contacts/[id] PATCH')
    expect(keys).toContain('contacts/[id]/tags DELETE')
  })

  it('calls or skips every method with a dynamic segment or a body id', () => {
    const missing = methods.filter(
      (m) =>
        (m.dynamic || m.key in BODY_IDS) && !called.has(m.key) && !(m.key in SKIP)
    )

    expect(missing.map((m) => m.key)).toEqual([])
  })

  it('knows which ids every body-reading method takes', () => {
    const unknown = methods.filter(
      (m) =>
        m.readsBody &&
        !(m.key in BODY_IDS) &&
        !(m.key in NO_BODY_IDS) &&
        !(m.key in SKIP)
    )

    expect(unknown.map((m) => m.key)).toEqual([])
  })

  it('puts another business’s id in every listed body field', () => {
    const uncovered = Object.entries(BODY_IDS).flatMap(([key, fields]) =>
      fields
        .filter(
          (field) =>
            !CASES.some(
              (c) => `${c.route} ${c.method}` === key && c.field === field
            )
        )
        .map((field) => `${key}: ${field}`)
    )

    expect(uncovered).toEqual([])
  })

  it('has a list check or a reason for every GET without a dynamic segment', () => {
    const listed = new Set(LISTS.map((l) => l.route))
    const missing = methods.filter(
      (m) =>
        m.method === 'GET' &&
        !m.dynamic &&
        !listed.has(m.route) &&
        !(m.route in NOT_LISTS)
    )

    expect(missing.map((m) => m.key)).toEqual([])
  })

  it('names no method that does not exist', () => {
    const named = [
      ...called,
      ...Object.keys(SKIP),
      ...Object.keys(STORED_IDS),
      ...Object.keys(BODY_IDS),
      ...Object.keys(NO_BODY_IDS),
      ...LISTS.map((l) => `${l.route} GET`),
      ...Object.keys(NOT_LISTS).map((route) => `${route} GET`),
    ]

    expect(named.filter((key) => !keys.includes(key))).toEqual([])
  })
})
