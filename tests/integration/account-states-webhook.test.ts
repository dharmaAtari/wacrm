import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encrypt } from '../../src/lib/whatsapp/encryption'
import {
  connectFakeWhatsApp,
  createLogin,
  insert,
  rows,
  type Login,
} from './helpers/businesses'
import { readEnv } from './helpers/env'
import { admin, removeTestUsers } from './helpers/users'

// What an incoming WhatsApp message does to a business of each status.
//
// Nothing here can leave this machine: the messages are plain text, the
// automation and the flow have no sending step, there is no AI config, and
// the webhook endpoint's host cannot resolve, so an attempted delivery shows
// up as a recorded failure. The crons are never called: they would act on
// every account in the database.
//
// Start the app with the same one-value META_APP_SECRET as this run.

let business: Login
let phoneNumberId: string
let endpoint: string

const SETTLE_MS = 3000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const senderPhone = () => `1555010${randomInt(1000, 9999)}`

async function setStatus(status: 'active' | 'suspended' | 'cancelled') {
  const { error } = await admin()
    .from('accounts')
    .update({ status })
    .eq('id', business.accountId)
  if (error) throw new Error(`Setting the status: ${error.message}`)
}

async function receive(from: string): Promise<string> {
  const secret = process.env.META_APP_SECRET
  if (!secret) throw new Error('Integration tests need META_APP_SECRET to be set.')
  const id = `wamid.integration-${randomUUID()}`
  const body = JSON.stringify({
    entry: [
      {
        id: 'integration-waba',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: from, profile: { name: 'Integration' } }],
              messages: [
                {
                  id,
                  from,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'integrationflow' },
                },
              ],
            },
          },
        ],
      },
    ],
  })
  const signature = createHmac('sha256', secret).update(body).digest('hex')
  const response = await fetch(new URL('/api/whatsapp/webhook', readEnv().appUrl), {
    method: 'POST',
    headers: { 'x-hub-signature-256': `sha256=${signature}` },
    body,
  })
  expect(response.status).toBe(200)
  return id
}

const storedMessages = (id: string) => rows('messages', 'message_id', id)
const count = async (table: string) =>
  (await rows(table, 'account_id', business.accountId)).length
const deliveryFailures = async () =>
  (await rows('webhook_endpoints', 'id', endpoint))[0].failure_count as number

/** What the business's automations, flows and webhooks have done so far. */
async function actions() {
  return {
    automationLogs: await count('automation_logs'),
    flowRuns: await count('flow_runs'),
    webhookAttempts: await deliveryFailures(),
  }
}

beforeAll(async () => {
  business = await createLogin()
  await connectFakeWhatsApp(business)
  const [config] = await rows('whatsapp_config', 'account_id', business.accountId)
  phoneNumberId = config.phone_number_id as string
  const owned = { account_id: business.accountId, user_id: business.id }

  const automation = await insert('automations', {
    ...owned,
    name: 'status automation',
    trigger_type: 'first_inbound_message',
    trigger_config: {},
    is_active: true,
  })
  await insert('automation_steps', {
    automation_id: automation,
    step_type: 'update_contact_field',
    step_config: { field: 'company', value: 'ran' },
    position: 0,
  })
  const flow = await insert('flows', {
    ...owned,
    name: 'status flow',
    trigger_type: 'keyword',
    trigger_config: { keywords: ['integrationflow'] },
    entry_node_id: 'start',
    status: 'active',
  })
  await insert('flow_nodes', {
    flow_id: flow,
    node_key: 'start',
    node_type: 'start',
    config: { next_node_key: 'end' },
  })
  await insert('flow_nodes', { flow_id: flow, node_key: 'end', node_type: 'end' })
  endpoint = await insert('webhook_endpoints', {
    account_id: business.accountId,
    url: 'https://hooks.integration.invalid/events',
    secret: encrypt('integration-test-secret'),
    events: ['message.received', 'conversation.created'],
    is_active: true,
  })
})

afterAll(async () => {
  await removeTestUsers()
})

describe('incoming message by account status', () => {
  it('is stored and acted on for an active business', async () => {
    const id = await receive(senderPhone())

    await expect
      .poll(actions, { timeout: 20_000 })
      .toMatchObject({ automationLogs: 1, flowRuns: 1, webhookAttempts: 2 })
    expect(await storedMessages(id)).toHaveLength(1)
  })

  it('is stored and not acted on for a suspended business', async () => {
    await setStatus('suspended')
    const before = await actions()

    const id = await receive(senderPhone())

    await expect
      .poll(async () => (await storedMessages(id)).length, { timeout: 20_000 })
      .toBe(1)
    await sleep(SETTLE_MS)
    expect(await actions()).toEqual(before)
  })

  it('is not stored for a cancelled business', async () => {
    await setStatus('cancelled')
    const contacts = await count('contacts')

    const id = await receive(senderPhone())

    await sleep(SETTLE_MS)
    expect(await storedMessages(id)).toHaveLength(0)
    expect(await count('contacts')).toBe(contacts)
  })
})
