import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
} from '@/types'
import { supabaseAdmin } from './admin-client'
import {
  accountStoppedMessage,
  loadAccountState,
  writableAccountIds,
} from '@/lib/account-state/load'
import { accountHasApiAccess } from '@/lib/api-keys/store'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from '@/lib/contacts/tag-chain'
import { engineSendText, engineSendTemplate, engineSendInteractive } from './meta-send'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { isBlockedDestinationError, pinnedFetch } from '@/lib/webhooks/pinned-fetch'
import { getT } from '@/lib/i18n/translate'
import { isWithinTimeWindow } from './time-of-day'
import { UserFacingError, errorForLog, publicErrorText } from '@/lib/errors'

/** Step errors land in automation_logs and are shown on the logs page. */
const tErr = getT('LibErrors.engine')
const tAuto = getT('Validation.automations')

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string
  /** Conversation the event belongs to, if any. */
  conversation_id?: string
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string
  /** How often the parked row was requeued after stalling. Never part of a run. */
  requeue_count?: number
}

export interface DispatchInput {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(input: DispatchInput): Promise<void> {
  try {
    const db = supabaseAdmin()

    if (!(await loadAccountState(db, input.accountId)).writable) return

    // Tenant isolation. `contactId` can be caller-supplied (the manual
    // POST /api/automations/engine entrypoint reads it straight from the
    // request body), and every step below runs through the service-role
    // client, which bypasses RLS. So before any step can touch the
    // contact, verify it actually belongs to this account. A foreign or
    // forged id is refused silently — callers are fire-and-forget, and a
    // distinct error would leak whether a given contact UUID exists.
    if (input.contactId) {
      const { data: owned, error: ownErr } = await db
        .from('contacts')
        .select('id')
        .eq('id', input.contactId)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (ownErr) {
        console.error('[automations] contact ownership check failed:', ownErr?.code)
        return
      }
      if (!owned) {
        console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
        return
      }
    }

    // Same argument for `context.conversation_id` (GHSA-m4fx-g6pr-hrw8).
    // It rides in on the same caller-supplied body, and every send step
    // writes a `messages` row and a `conversations` preview update keyed
    // on it through the service-role client — so an unvalidated id let a
    // caller inject a message into another tenant's conversation. Refuse
    // the same way: silently, with no existence oracle.
    if (input.context?.conversation_id) {
      const { data: conv, error: convErr } = await db
        .from('conversations')
        .select('id')
        .eq('id', input.context.conversation_id)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (convErr) {
        console.error('[automations] conversation ownership check failed:', convErr?.code)
        return
      }
      if (!conv) {
        console.warn(
          '[automations] conversation not in account, refusing dispatch',
          input.context.conversation_id,
        )
        return
      }
    }

    const { data: automations, error } = await db
      .from('automations')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('trigger_type', input.triggerType)
      .eq('is_active', true)

    if (error) {
      console.error('[automations] fetch failed:', error?.code)
      return
    }
    if (!automations || automations.length === 0) return

    for (const automation of automations as Automation[]) {
      if (!triggerMatches(automation, input.context)) continue
      try {
        await executeAutomation(automation, input)
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, errorForLog(err))
      }
    }
  } catch (err) {
    console.error('[automations] dispatch failed:', errorForLog(err))
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  parked_step_id?: string | null
  context: AutomationContext
}): Promise<void> {
  const db = supabaseAdmin()

  const account = await loadAccountState(db, pending.account_id)
  if (!account.writable) {
    // A status that cannot be loaded may be fine next run, so the wait
    // goes back in the queue. A known one ends it: it must not fire late.
    if (account.status === null) await requeueRun({ id: pending.id, account_id: pending.account_id, log_id: pending.log_id })
    else await markPending(pending.id, pending.account_id, 'expired')
    return
  }

  const { data: automation, error } = await db
    .from('automations')
    .select('*')
    .eq('id', pending.automation_id)
    .eq('account_id', pending.account_id)
    .single()

  if (error || !automation) {
    console.error('[automations] resume: missing automation', pending.automation_id, error?.code)
    await markPending(pending.id, pending.account_id, 'failed')
    return
  }

  if (!(automation as Automation).is_active) {
    await markPending(pending.id, pending.account_id, 'expired')
    await setLogError(pending.log_id, pending.account_id, tErr('pausedWhileWaiting'))
    return
  }

  try {
    const resumePoint = await resolveResumePoint(pending, pending.automation_id)
    if (!resumePoint) {
      await markPending(pending.id, pending.account_id, 'expired')
      await setLogError(pending.log_id, pending.account_id, tErr('stepRemovedWhileWaiting'))
      return
    }
    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: runContext(pending.context),
      ...resumePoint,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
      pendingId: pending.id,
    })
    await markPending(pending.id, pending.account_id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', errorForLog(err))
    await markPending(pending.id, pending.account_id, 'failed')
  }
}

/** How long a `wait_for_reply` step waits: WhatsApp's 24h service window. */
export const REPLY_WAIT_MS = 24 * 60 * 60 * 1000

export interface AwaitingReplyInput {
  accountId: string
  contactId: string
  /** The inbound that may be the reply. Overwrites the parked run's
   *  message fields so the steps after the wait see the reply. */
  context: Pick<AutomationContext, 'message_text' | 'conversation_id' | 'interactive_reply_id'>
}

/**
 * Hand an inbound message to the contact's automation run that is parked
 * at a `wait_for_reply` step, if there is one.
 *
 * Returns true when a parked run took the message — the caller then
 * skips the content triggers (`new_message_received`, `keyword_match`,
 * `interactive_reply`) and AI auto-reply for it, the same way a Flow
 * consuming a message suppresses them.
 *
 * Must never throw — it runs inside the webhook's `after()` block.
 */
export async function resumeAwaitingReply(input: AwaitingReplyInput): Promise<boolean> {
  let claimedId: string | null = null
  try {
    const db = supabaseAdmin()
    if (!(await loadAccountState(db, input.accountId)).writable) return false
    // Newest first; a park supersedes older waits, so normally there is
    // at most one. The deadline is checked here rather than trusted to
    // the cron sweep, so an expired wait is never resumed even when the
    // cron isn't running.
    const { data: rows, error } = await db
      .from('automation_pending_executions')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('contact_id', input.contactId)
      .eq('status', 'awaiting_reply')
      .gt('run_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) {
      console.error('[automations] awaiting-reply lookup failed:', error?.code)
      return false
    }
    const pending = rows?.[0] as PendingRow | undefined
    if (!pending) return false

    // Always overwrite all three, so a typed reply can't inherit a
    // stale tap id from the message that started the run.
    const context: AutomationContext = {
      ...(pending.context ?? {}),
      message_text: input.context.message_text ?? '',
      conversation_id: input.context.conversation_id,
      interactive_reply_id: input.context.interactive_reply_id,
    }

    // Claim it. Gated on the CURRENT status so two deliveries racing on
    // the same parked run can't both resume it. If this process dies,
    // the run is requeued: due at once, and still holding the reply.
    const claimedAt = new Date().toISOString()
    const { data: claim, error: claimError } = await db
      .from('automation_pending_executions')
      .update({ status: 'running', claimed_at: claimedAt, run_at: claimedAt, context })
      .eq('id', pending.id)
      .eq('account_id', input.accountId)
      .eq('status', 'awaiting_reply')
      .select('id')
      .maybeSingle()
    if (claimError) console.error('[automations] awaiting-reply claim failed:', claimError.code)
    if (!claim) return false
    claimedId = pending.id

    const { data: automation } = await db
      .from('automations')
      .select('*')
      .eq('id', pending.automation_id)
      .eq('account_id', input.accountId)
      .maybeSingle()
    if (!automation || !(automation as Automation).is_active) {
      // Paused or deleted while waiting: drop the wait and let the
      // message go through the normal triggers instead.
      await markPending(pending.id, input.accountId, 'expired')
      await setLogError(pending.log_id, input.accountId, tErr('pausedWhileWaitingForReply'))
      return false
    }

    const resumePoint = await resolveResumePoint(pending, pending.automation_id)
    if (!resumePoint) {
      await markPending(pending.id, input.accountId, 'expired')
      await setLogError(pending.log_id, input.accountId, tErr('stepRemovedWhileWaiting'))
      return false
    }

    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context,
      ...resumePoint,
      logId: pending.log_id,
      triggerEvent: 'resumed_reply',
      pendingId: pending.id,
    })
    await markPending(pending.id, input.accountId, 'done')
    return true
  } catch (err) {
    console.error('[automations] awaiting-reply resume failed:', errorForLog(err))
    if (claimedId) {
      // The message was already taken by the claim; report it consumed so
      // it doesn't ALSO fan out to other automations.
      await markPending(claimedId, input.accountId, 'failed').catch(() => {})
      return true
    }
    return false
  }
}

/**
 * Close out `wait_for_reply` runs whose 24h deadline passed with no
 * reply. Called from the automations cron. Nothing is sent to the
 * customer; the log stays `partial` with an explanatory error_message.
 * Returns how many runs expired.
 */
export async function expireAwaitingReplies(now: Date = new Date()): Promise<number> {
  const db = supabaseAdmin()
  const { data: due, error: dueError } = await db
    .from('automation_pending_executions')
    .select('account_id')
    .eq('status', 'awaiting_reply')
    .lte('run_at', now.toISOString())
  if (dueError) {
    console.error('[automations] expire awaiting replies failed:', dueError.code)
    return 0
  }
  const accountIds = await writableAmong(due)
  if (accountIds.length === 0) return 0

  const { data, error } = await db
    .from('automation_pending_executions')
    .update({ status: 'expired' })
    .eq('status', 'awaiting_reply')
    .lte('run_at', now.toISOString())
    .in('account_id', accountIds)
    .select('id, log_id, account_id')
  if (error) {
    console.error('[automations] expire awaiting replies failed:', error?.code)
    return 0
  }
  const rows = (data ?? []) as { id: string; account_id: string; log_id: string | null }[]
  for (const row of rows) {
    await setLogError(row.log_id, row.account_id, tErr('noReplyWithin24h'))
  }
  return rows.length
}

interface PendingRow {
  id: string
  automation_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  parked_step_id?: string | null
  context: AutomationContext | null
}

type ResumePoint = Pick<ExecuteArgs, 'parentStepId' | 'branch' | 'startPosition'>

async function resolveResumePoint(
  pending: Pick<PendingRow, 'parent_step_id' | 'branch' | 'next_step_position' | 'parked_step_id'>,
  automationId: string,
): Promise<ResumePoint | null> {
  if (pending.parked_step_id) {
    const { data: parkedStep, error } = await supabaseAdmin()
      .from('automation_steps')
      .select('id, parent_step_id, branch, position')
      .eq('id', pending.parked_step_id)
      .eq('automation_id', automationId)
      .maybeSingle()
    if (error) throw new Error(`resume point lookup failed: ${error.code}`)
    if (!parkedStep) return null
    const step = parkedStep as Pick<AutomationStep, 'parent_step_id' | 'branch' | 'position'>
    return {
      parentStepId: step.parent_step_id ?? null,
      branch: step.parent_step_id ? (step.branch ?? 'yes') : null,
      startPosition: step.position + 1,
    }
  }
  if (pending.branch !== null && pending.parent_step_id === null) return null
  return {
    parentStepId: pending.parent_step_id,
    branch: pending.branch,
    startPosition: pending.next_step_position,
  }
}

export const STALLED_CLAIM_MS = 15 * 60 * 1000

/** A run that still stalls after this many requeues is settled as failed. */
const MAX_STALLED_REQUEUES = 3

function runContext(stored: AutomationContext | null | undefined): AutomationContext {
  const context = { ...stored }
  delete context.requeue_count
  return context
}

export async function claimPendingExecution(id: string, now: Date = new Date()): Promise<boolean> {
  const { data } = await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status: 'running', claimed_at: now.toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  return Boolean(data)
}

/**
 * Puts runs whose claim went stale back in the queue, one at a time: one
 * that cannot go back must not hold up the others.
 */
export async function requeueStalledExecutions(now: Date = new Date()): Promise<number> {
  const db = supabaseAdmin()
  const stalledBefore = new Date(now.getTime() - STALLED_CLAIM_MS).toISOString()
  const { data: stalled, error: stalledError } = await db
    .from('automation_pending_executions')
    .select('id, account_id, log_id, claimed_at, context')
    .eq('status', 'running')
    .lt('claimed_at', stalledBefore)
    // Newest first: of two runs for one step, the newer one is kept.
    .order('created_at', { ascending: false })
  if (stalledError) {
    console.error('[automations] requeue stalled executions failed:', stalledError.code)
    return 0
  }
  const accountIds = new Set(await writableAmong(stalled))
  let requeued = 0
  for (const row of (stalled ?? []) as ClaimedRun[]) {
    if (!accountIds.has(row.account_id)) continue
    const count = row.context?.requeue_count ?? 0
    if (count >= MAX_STALLED_REQUEUES) {
      await failStalledRun(row)
    } else if (await requeueRun({ ...row, context: { ...row.context, requeue_count: count + 1 } })) {
      requeued++
    }
  }
  return requeued
}

interface ClaimedRun {
  id: string
  account_id: string
  log_id: string | null
  /** Given, the run is only moved if nobody has refreshed its claim. */
  claimed_at?: string
  /** Given, stored on the row as it goes back in the queue. */
  context?: AutomationContext | null
}

/** Move a claimed run on, if it is still claimed as it was read. */
function moveClaimedRun(
  run: ClaimedRun,
  values: {
    status: 'pending' | 'superseded' | 'failed'
    claimed_at?: null
    context?: AutomationContext
  },
) {
  const update = supabaseAdmin()
    .from('automation_pending_executions')
    .update(values)
    .eq('id', run.id)
    .eq('account_id', run.account_id)
    .eq('status', 'running')
  return (run.claimed_at ? update.eq('claimed_at', run.claimed_at) : update).select('id')
}

async function failStalledRun(run: ClaimedRun): Promise<void> {
  const { data, error } = await moveClaimedRun(run, { status: 'failed' })
  if (error) {
    console.error('[automations] fail stalled run failed:', error.code)
    return
  }
  if ((data ?? []).length > 0) await finalizeLog(run.log_id, run.account_id, 'failed', tErr('stalledTooOften'))
}

/**
 * Put one claimed run back in the queue. Only one run per automation,
 * contact and step may be pending (migration 065): if another already
 * is, this one is superseded. True when the run was requeued.
 */
async function requeueRun(run: ClaimedRun): Promise<boolean> {
  let result = await moveClaimedRun(run, {
    status: 'pending',
    claimed_at: null,
    ...(run.context ? { context: run.context } : {}),
  })
  const replaced = result.error?.code === UNIQUE_VIOLATION
  if (replaced) result = await moveClaimedRun(run, { status: 'superseded' })
  if (result.error) {
    console.error('[automations] requeue run failed:', result.error.code)
    return false
  }
  const moved = (result.data ?? []).length > 0
  if (moved && replaced) await setLogError(run.log_id, run.account_id, tErr('supersededByNewerRun'))
  return moved && !replaced
}

/** The accounts of these parked rows that may still act. */
function writableAmong(rows: unknown): Promise<string[]> {
  return writableAccountIds(
    supabaseAdmin(),
    ((rows ?? []) as { account_id: string }[]).map((row) => row.account_id),
  )
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

async function executeAutomation(automation: Automation, input: DispatchInput) {
  const db = supabaseAdmin()

  const { data: log, error: logErr } = await db
    .from('automation_logs')
    .insert({
      automation_id: automation.id,
      // Tenancy: matches automation.account_id (NOT NULL post-017).
      account_id: automation.account_id,
      // Audit: keeps the historical "author of this automation"
      // pointer so logs still attribute to the right user even
      // after teammates join the account.
      user_id: automation.user_id,
      contact_id: input.contactId ?? null,
      trigger_event: input.triggerType,
      steps_executed: [],
      // Seeded pessimistically. The row is written BEFORE any step runs,
      // and every terminal path below overwrites it (`appendResults` at
      // the outermost scope, or `finalizeLog`). Seeding 'success' meant a
      // run that died mid-flight — the process frozen, the pod recycled —
      // left a permanent `status: 'success'` with `steps_executed: []`,
      // indistinguishable from an automation that genuinely had nothing
      // to do. 'failed' inverts that: the status only becomes success if
      // execution actually reached the end. See issue #409.
      status: 'failed',
    })
    .select()
    .single()

  if (logErr || !log) {
    console.error('[automations] cannot create log:', logErr?.code)
    return
  }

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: runContext(input.context),
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  })

  // Atomic counter update via the SQL function from migration 007.
  // Doing this with a client-side read-modify-write raced when the
  // same automation fired for two contacts simultaneously — both
  // would read N and both write N+1, losing one count permanently.
  const { error: rpcErr } = await db.rpc('increment_automation_execution_count', {
    p_automation_id: automation.id,
  })
  if (rpcErr) {
    console.error('[automations] increment counter failed:', rpcErr?.code)
  }
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: 'yes' | 'no' | null
  startPosition: number
  logId: string | null
  triggerEvent: string
  /** The claimed row of a resumed run. */
  pendingId?: string
  scopeChain?: readonly string[]
}

/**
 * How a scope ended. `suspended` means a `wait` / `wait_for_reply` step
 * parked the run: every enclosing scope must stop too, or the steps
 * after a condition would run before the branch's own remaining steps.
 */
type ScopeOutcome = 'completed' | 'suspended' | 'failed'

async function executeStepsFrom(args: ExecuteArgs): Promise<ScopeOutcome> {
  const db = supabaseAdmin()

  const baseQuery = db
    .from('automation_steps')
    .select('*')
    .eq('automation_id', args.automation.id)
    .gte('position', args.startPosition)
    .order('position', { ascending: true })

  const scoped =
    args.parentStepId === null
      ? baseQuery.is('parent_step_id', null)
      : baseQuery.eq('parent_step_id', args.parentStepId).eq('branch', args.branch ?? 'yes')

  const { data: steps, error: stepsErr } = await scoped

  if (stepsErr) {
    console.error('[automations] step load failed:', stepsErr?.code)
    await finalizeLog(args.logId, args.automation.account_id, 'failed', tAuto('stepFailed'))
    return 'failed'
  }
  if (!steps || steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, args.automation.account_id, 'success', null)
    }
    return 'completed'
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as AutomationStep[]) {
    if (args.pendingId) await refreshClaim(args.pendingId, args.automation.account_id)

    // A run may outlast a suspension, so each step asks again.
    const account = await loadAccountState(db, args.automation.account_id)
    if (!account.writable) {
      errorMessage = accountStoppedMessage(account.status)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: errorMessage,
      })
      status = 'failed'
      break
    }

    // `wait` is the suspension point: enqueue and stop processing this
    // scope. The cron endpoint will pick it up later.
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const waitErr = await parkForWait(step, args, new Date(Date.now() + waitMs(cfg)))
      if (waitErr) {
        console.error('[automations] schedule wait failed:', waitErr?.code)
        errorMessage = tErr('scheduleWaitFailed')
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'failed',
          detail: errorMessage,
        })
        status = 'failed'
        break
      }
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      })
      return suspend(args, results, errorMessage)
    }

    try {
      if (step.step_type === 'condition') {
        if ((args.scopeChain ?? []).includes(step.id)) {
          throw new UserFacingError(tErr('stepCycle'))
        }
        const cfg = step.step_config as ConditionStepConfig
        const taken = await evaluateCondition(cfg, args)
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${taken ? 'yes' : 'no'}`,
        })
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        const branchOutcome = await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch: taken ? 'yes' : 'no',
          startPosition: 0,
          logId: args.logId,
          scopeChain: [...(args.scopeChain ?? []), step.id],
        })
        // The branch parked: stop here too. The steps after this
        // condition run when the branch resumes and climbs back out
        // (see runResumed).
        if (branchOutcome === 'suspended') {
          return suspend(args, results, errorMessage)
        }
        if (branchOutcome === 'failed') {
          status = 'failed'
          break
        }
        continue
      }

      const detail = await runStep(step, args)
      if (waitsForReply(step)) {
        await parkForReply(step, args)
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: `${detail}; waiting for reply`,
        })
        return suspend(args, results, errorMessage)
      }
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      })
    } catch (err) {
      console.error('[automations] step failed:', errorForLog(err))
      const msg = publicErrorText(err, tAuto('stepFailed'))
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, args.automation.account_id, results, status, errorMessage)
  } else {
    // Nested branch — just append results; parent scope decides final status.
    await appendResults(args.logId, args.automation.account_id, results, null, errorMessage)
  }
  return status === 'failed' ? 'failed' : 'completed'
}

/**
 * Keep a running run's claim young, so that only one that has stopped
 * goes stale and is requeued.
 */
async function refreshClaim(id: string, accountId: string): Promise<void> {
  const { error } = await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ claimed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('account_id', accountId)
    .eq('status', 'running')
  if (error) console.error('[automations] claim refresh failed:', error.code)
}

/** Record a parked scope's results and report the suspension upward. */
async function suspend(
  args: ExecuteArgs,
  results: AutomationLogStepResult[],
  errorMessage: string | null,
): Promise<ScopeOutcome> {
  // Only the outermost scope owns the log status (same rule as below).
  await appendResults(
    args.logId,
    args.automation.account_id,
    results,
    args.parentStepId === null ? 'partial' : null,
    errorMessage,
  )
  return 'suspended'
}

/**
 * Continue a parked run, then climb out of every enclosing condition
 * branch. A run can park inside a branch; once that branch's remaining
 * steps finish, execution has to carry on after the condition that owns
 * it, in the condition's own scope, all the way back to the root.
 */
async function runResumed(args: ExecuteArgs): Promise<void> {
  const db = supabaseAdmin()
  let outcome = await executeStepsFrom(args)
  let owner = args.parentStepId
  const climbed = new Set<string>()

  while (outcome === 'completed' && owner !== null) {
    if (climbed.has(owner)) {
      await setLogStatus(args.logId, args.automation.account_id, 'failed')
      return
    }
    climbed.add(owner)
    const { data: cond, error: condError } = await db
      .from('automation_steps')
      .select('id, parent_step_id, branch, position')
      .eq('id', owner)
      .eq('automation_id', args.automation.id)
      .maybeSingle()
    if (condError) {
      // Not the same as a deleted condition: the steps after it were not run.
      await finalizeLog(args.logId, args.automation.account_id, 'failed', tAuto('stepFailed'))
      assertStepQuery(condError)
    }
    if (!cond) {
      // The condition was deleted while the run was parked — nothing
      // left to climb into. What did run, ran successfully.
      await setLogStatus(args.logId, args.automation.account_id, 'success')
      return
    }
    const c = cond as Pick<AutomationStep, 'parent_step_id' | 'branch' | 'position'>
    owner = c.parent_step_id ?? null
    outcome = await executeStepsFrom({
      ...args,
      parentStepId: owner,
      branch: c.branch ?? null,
      startPosition: c.position + 1,
    })
  }

  // A nested scope never sets the log status itself, so a failure there
  // has to be promoted here or the log stays `partial` forever.
  if (outcome === 'failed' && owner !== null) {
    await setLogStatus(args.logId, args.automation.account_id, 'failed')
  }
}

const UNIQUE_VIOLATION = '23505'

async function parkForWait(
  step: AutomationStep,
  args: ExecuteArgs,
  runAt: Date,
): Promise<{ message: string; code?: string } | null> {
  const db = supabaseAdmin()
  // Suspended while the run was going: park nothing that could fire later.
  if (!(await loadAccountState(db, args.automation.account_id)).writable) {
    return { message: 'account is not writable' }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (args.contactId) {
      const { data: retired, error: supErr } = await db
        .from('automation_pending_executions')
        .update({ status: 'superseded' })
        .eq('account_id', args.automation.account_id)
        .eq('automation_id', args.automation.id)
        .eq('contact_id', args.contactId)
        .eq('parked_step_id', step.id)
        .eq('status', 'pending')
        .select('log_id')
      if (supErr) return supErr
      for (const row of (retired ?? []) as { log_id: string | null }[]) {
        if (row.log_id !== args.logId) {
          await setLogError(row.log_id, args.automation.account_id, tErr('supersededByNewerRun'))
        }
      }
    }
    const { error } = await db.from('automation_pending_executions').insert({
      automation_id: args.automation.id,
      account_id: args.automation.account_id,
      user_id: args.automation.user_id,
      contact_id: args.contactId,
      log_id: args.logId,
      parent_step_id: args.parentStepId,
      branch: args.branch,
      next_step_position: step.position + 1,
      parked_step_id: step.id,
      context: args.context,
      run_at: runAt.toISOString(),
      status: 'pending',
    })
    const lostRace = (error as { code?: string } | null)?.code === UNIQUE_VIOLATION
    if (!error || !lostRace || attempt === 1) return error
  }
  return null
}

function waitsForReply(step: AutomationStep): boolean {
  if (step.step_type !== 'send_buttons' && step.step_type !== 'send_list') return false
  return (step.step_config as SendButtonsStepConfig).wait_for_reply === true
}

/**
 * Park the run after an interactive send until the contact replies.
 * The newest menu wins: any other run already waiting on this contact
 * is superseded, so a reply can never resume a stale menu.
 */
async function parkForReply(step: AutomationStep, args: ExecuteArgs): Promise<void> {
  if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: step.step_type }))
  const db = supabaseAdmin()
  if (!(await loadAccountState(db, args.automation.account_id)).writable) {
    throw new UserFacingError(tErr('parkForReplyFailed'))
  }
  const { error: supErr } = await db
    .from('automation_pending_executions')
    .update({ status: 'superseded' })
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .eq('status', 'awaiting_reply')
  if (supErr) {
    console.error('[automations] park for reply failed:', supErr?.code)
    throw new UserFacingError(tErr('parkForReplyFailed'))
  }
  const { error } = await db.from('automation_pending_executions').insert({
    automation_id: args.automation.id,
    account_id: args.automation.account_id,
    user_id: args.automation.user_id,
    contact_id: args.contactId,
    log_id: args.logId,
    parent_step_id: args.parentStepId,
    branch: args.branch,
    next_step_position: step.position + 1,
    parked_step_id: step.id,
    context: args.context,
    // For awaiting_reply rows run_at is the reply deadline (migration 045).
    run_at: new Date(Date.now() + REPLY_WAIT_MS).toISOString(),
    status: 'awaiting_reply',
  })
  if (error) {
    console.error('[automations] park for reply failed:', error?.code)
    throw new UserFacingError(tErr('parkForReplyFailed'))
  }
}

/**
 * A failed query must fail the step, or it is logged as done. Only the
 * code travels on: the database's message can quote the row.
 */
function assertStepQuery(error: { code?: string } | null): void {
  if (error) throw Object.assign(new Error('step query failed'), { code: error.code })
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  const db = supabaseAdmin()

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: 'send_message' }))
      const text = interpolate(cfg.text, args)
      if (!text.trim()) throw new UserFacingError(tErr('emptyText'))
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        source: 'automation',
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as SendButtonsStepConfig | SendListStepConfig
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: step.step_type }))
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload)
      if (!check.ok) throw new UserFacingError(check.error)
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        source: 'automation',
        payload,
      })
      return `interactive sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: 'send_template' }))
      if (!cfg.template_name) throw new UserFacingError(tErr('needsTemplateName'))
      const conversationId = await resolveConversationId(args)
      // Meta templates use positional {{1}}, {{2}}, … placeholders, so
      // we MUST emit params in strict numeric order. Lexicographic sort
      // of "1", "2", …, "10" yields "1", "10", "2", … which silently
      // scrambles every template with ≥10 variables.
      const params = cfg.variables
        ? Object.keys(cfg.variables)
            .sort((a, b) => {
              const na = Number(a)
              const nb = Number(b)
              const aNum = Number.isFinite(na)
              const bNum = Number.isFinite(nb)
              if (aNum && bNum) return na - nb
              if (aNum) return -1
              if (bNum) return 1
              return a.localeCompare(b)
            })
            .map((k) => String(cfg.variables![k]))
        : []
      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        source: 'automation',
        templateName: cfg.template_name,
        language: cfg.language,
        params,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new UserFacingError(tErr('needsContactAndTag', { step: 'add_tag' }))
      const added = await addContactTagIfAbsent(db, {
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagId: cfg.tag_id,
      })
      if (!added) return `tag ${cfg.tag_id} already present`

      const depth = getTagChainDepth(args.context)
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        console.warn('[automations] tag_added chain depth limit reached', {
          automationId: args.automation.id,
          contactId: args.contactId,
          tagId: cfg.tag_id,
          depth,
        })
        return `tag ${cfg.tag_id} added; tag_added dispatch skipped at depth ${depth}`
      }

      await runAutomationsForTrigger({
        accountId: args.automation.account_id,
        triggerType: 'tag_added',
        contactId: args.contactId,
        context: {
          ...args.context,
          tag_id: cfg.tag_id,
          vars: {
            ...(args.context.vars ?? {}),
            _tag_chain_depth: depth + 1,
          },
        },
      })
      return `tag ${cfg.tag_id} added and tag_added dispatched`
    }

    case 'remove_tag': {
      // See add_tag: tenant scoping relies on the runAutomationsForTrigger
      // ownership guard, since contact_tags carries no account_id.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new UserFacingError(tErr('needsContactAndTag', { step: 'remove_tag' }))
      const { error } = await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.tag_id)
      assertStepQuery(error)
      return `tag ${cfg.tag_id} removed`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: 'assign_conversation' }))
      let agentId = cfg.agent_id
      if (cfg.mode === 'round_robin') {
        // Pick any member of the account. The existing implementation
        // only ever returned the automation's author; preserving that
        // shape until a real round-robin algorithm replaces it.
        const { data: profiles, error } = await db
          .from('profiles')
          .select('user_id')
          .eq('account_id', args.automation.account_id)
          .limit(1)
        assertStepQuery(error)
        agentId = profiles?.[0]?.user_id
      }
      if (!agentId) return 'no agent resolved'
      const { error } = await db
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      assertStepQuery(error)
      return `assigned to ${agentId}`
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: 'update_contact_field' }))
      // Resolve workflow variables ({{ vars.* }}, {{ message.text }}) so custom
      // values can be populated dynamically from the triggering context.
      const value = interpolate(cfg.value, args)

      // Custom fields are encoded as `custom:<custom_field_id>`; anything else
      // is a built-in contact column.
      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length)
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`
        }
        // Defense in depth: the service-role client bypasses RLS, so confirm
        // the field definition belongs to this account before writing.
        const { data: field, error: fieldErr } = await db
          .from('custom_fields')
          .select('id')
          .eq('id', customFieldId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()
        assertStepQuery(fieldErr)
        if (!field) {
          return `field ${cfg.field} not writable from automations`
        }
        // Upsert on the table's UNIQUE(contact_id, custom_field_id) so repeated
        // runs overwrite rather than duplicate. Tenancy is enforced above and,
        // for the contact side, by the entry-point ownership guard.
        const { error } = await db
          .from('contact_custom_values')
          .upsert(
            { contact_id: args.contactId, custom_field_id: customFieldId, value },
            { onConflict: 'contact_id,custom_field_id' },
          )
        assertStepQuery(error)
        return `custom field updated`
      }

      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`
      }
      // Defense in depth: scope the service-role write to the account so
      // a future caller that skips the entry-point ownership guard still
      // cannot write across tenants.
      const { error } = await db
        .from('contacts')
        .update({ [cfg.field]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
      assertStepQuery(error)
      return `${cfg.field} updated`
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig
      if (!cfg.pipeline_id || !cfg.stage_id) throw new UserFacingError(tErr('needsPipelineStage'))
      // Match the account's configured default currency rather than
      // the static `deals.currency` DB default — keeps automation-
      // created deals consistent with the one-currency-per-account
      // rule. Fall back to USD if the row is somehow
      // missing the value (pre-021 forks).
      const { data: acct, error: acctErr } = await db
        .from('accounts')
        .select('default_currency')
        .eq('id', args.automation.account_id)
        .maybeSingle()
      assertStepQuery(acctErr)
      const { error } = await db.from('deals').insert({
        // Tenancy + audit, same split as automation_logs above.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        pipeline_id: cfg.pipeline_id,
        stage_id: cfg.stage_id,
        contact_id: args.contactId,
        title: interpolate(cfg.title, args),
        value: cfg.value ?? 0,
        currency: acct?.default_currency ?? 'USD',
        status: 'open',
      })
      assertStepQuery(error)
      return 'deal created'
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new UserFacingError(tErr('needsUrl'))
      // A plan without API access gets no outgoing webhooks (decision 0006).
      if (!(await accountHasApiAccess(db, args.automation.account_id))) {
        throw new UserFacingError(tErr('webhookPlanNoApi'))
      }
      // SSRF guard: the URL and headers are account-controlled and the
      // server makes the request, so refuse any destination that resolves
      // to a private / loopback / link-local / reserved address. Mirrors
      // the webhook_endpoints delivery path (see lib/webhooks/deliver.ts).
      if (!(await isDeliverableUrl(cfg.url))) {
        throw new UserFacingError(tErr('destinationNotAllowed'))
      }
      const body = cfg.body_template ? interpolate(cfg.body_template, args) : JSON.stringify(args.context)
      const res = await pinnedFetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
        body,
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, defeating the guard above. Bound the request
        // so a hung/slow internal host can't tie up the runner.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      }).catch((err: unknown) => {
        if (isBlockedDestinationError(err)) throw new UserFacingError(tErr('destinationNotAllowed'))
        throw err
      })
      if (!res.ok) throw new UserFacingError(tErr('webhookStatus', { status: String(res.status) }))
      return `webhook ${res.status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new UserFacingError(tErr('needsContact', { step: 'close_conversation' }))
      const { error } = await db
        .from('conversations')
        .update({ status: 'closed', updated_at: new Date().toISOString() })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      assertStepQuery(error)
      return 'conversation closed'
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use. Prefer the id the
 * webhook handed us (it's the one that just got the inbound message);
 * fall back to the contact's conversation for resumed/wait paths and
 * manual engine POSTs. Throws if none exists — send steps have
 * no meaningful target without a conversation.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) {
    // Re-verify rather than trust the context. Dispatch already checks
    // a caller-supplied id, but a resumed run replays a context that
    // was persisted rows ago, and this is the last point before a
    // service-role write keyed on it (GHSA-m4fx-g6pr-hrw8).
    const { data, error } = await supabaseAdmin()
      .from('conversations')
      .select('id')
      .eq('id', fromCtx)
      .eq('account_id', args.automation.account_id)
      .maybeSingle()
    if (error) {
      console.error('[automations] conversation lookup failed:', error?.code)
      throw new UserFacingError(getT('LibErrors.send')('conversationLookupFailed'))
    }
    if (!data?.id) throw new UserFacingError(tErr('conversationNotInAccount'))
    return data.id as string
  }
  if (!args.contactId) throw new UserFacingError(tErr('noContactForConversation'))
  const { data, error } = await supabaseAdmin()
    .from('conversations')
    .select('id')
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .maybeSingle()
  if (error) {
      console.error('[automations] conversation lookup failed:', error?.code)
      throw new UserFacingError(getT('LibErrors.send')('conversationLookupFailed'))
    }
  if (!data?.id) {
    throw new UserFacingError(
      tErr(args.triggerEvent === 'tag_added' ? 'tagAddedNoConversation' : 'noConversation'),
    )
  }
  return data.id as string
}

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]'

/**
 * Whole-word keyword test, behind `match_type: 'word'` (issue #409 — a
 * one-letter keyword under `contains` fires on every message containing
 * that letter, e.g. "k" on "thanks").
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]` and so
 * breaks two cases that matter for WhatsApp traffic:
 *
 *   - A keyword carrying punctuation: `/\bhi!\b/` demands a word character
 *     after the "!", so it never matches "say hi!".
 *   - Any non-Latin script: every character of "안녕" is a non-word
 *     character to `\b`, so `/\b안녕\b/` matches nothing at all.
 *
 * Unicode-aware lookarounds handle both. Note this really is word-based:
 * it won't find "안녕" inside "안녕하세요", because a language that doesn't
 * delimit words with spaces has no word edge there. That's what `contains`
 * is for, and it stays the default.
 *
 * Exported for direct unit testing of the escaping / boundary edges.
 */
export function matchesWholeWord(
  text: string,
  keyword: string,
  caseSensitive = false,
): boolean {
  if (!keyword) return false
  // The keyword is account-supplied free text, so metacharacters have to
  // be literal — otherwise "(" is an unterminated group and RegExp throws.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`,
    caseSensitive ? 'u' : 'iu',
  )
  return pattern.test(text)
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig
    if (!cfg?.keywords || cfg.keywords.length === 0) return false
    const text = (ctx?.message_text ?? '').toString()
    if (!text) return false
    if (cfg.match_type === 'word') {
      return cfg.keywords.some((raw) =>
        matchesWholeWord(text, raw, cfg.case_sensitive),
      )
    }
    const haystack = cfg.case_sensitive ? text : text.toLowerCase()
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase()
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
    })
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig
    const replyId = ctx?.interactive_reply_id
    if (!replyId || !Array.isArray(cfg?.reply_ids) || cfg.reply_ids.length === 0) {
      return false
    }
    return cfg.reply_ids.includes(replyId)
  }

  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig
    const tagId = ctx?.tag_id
    return Boolean(tagId && cfg?.tag_id && cfg.tag_id === tagId)
  }

  return true
}

async function evaluateCondition(cfg: ConditionStepConfig, args: ExecuteArgs): Promise<boolean> {
  const db = supabaseAdmin()
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false
      // contact_tags has no account_id column (its RLS keys off the parent
      // contact), so tenant scoping here relies on the contact-ownership
      // guard in runAutomationsForTrigger.
      const { count, error } = await db
        .from('contact_tags')
        .select('id', { count: 'exact', head: true })
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.operand)
      assertStepQuery(error)
      return (count ?? 0) > 0
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand || !(cfg.value ?? '').trim()) return false
      // Scope to the account so the condition can't be turned into a
      // cross-tenant read oracle via the service-role client.
      const { data, error } = await db
        .from('contacts')
        .select(cfg.operand)
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      assertStepQuery(error)
      const v = (data as Record<string, unknown> | null)?.[cfg.operand]
      return v != null && String(v) === String(cfg.value)
    }
    case 'message_content': {
      const needle = (cfg.value ?? '').trim().toLowerCase()
      if (!needle) return false
      const text = (args.context.message_text ?? '').toString()
      return text.toLowerCase().includes(needle)
    }
    case 'time_of_day':
      return isWithinTimeWindow(cfg.operand, new Date(), cfg.timezone)
    default:
      return false
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, prop] = String(key).split('.')
    if (ns === 'message' && prop === 'text') return String(args.context.message_text ?? '')
    if (ns === 'vars' && prop) return String(args.context.vars?.[prop] ?? '')
    return ''
  })
}

async function appendResults(
  logId: string | null,
  accountId: string,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const db = supabaseAdmin()
  const { data: existing } = await db
    .from('automation_logs')
    .select('steps_executed, status')
    .eq('id', logId)
    .eq('account_id', accountId)
    .single()
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const update: Record<string, unknown> = { steps_executed: merged }
  // Only overwrite status on the outermost scope — nested branches pass null.
  if (status !== null) {
    update.status = status
  }
  if (errorMessage) update.error_message = errorMessage
  await db.from('automation_logs').update(update).eq('id', logId).eq('account_id', accountId)
}

async function finalizeLog(
  logId: string | null,
  accountId: string,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status, error_message: errorMessage })
    .eq('id', logId)
    .eq('account_id', accountId)
}

/** Status-only update, for when error_message must be left as it is. */
async function setLogStatus(
  logId: string | null,
  accountId: string,
  status: 'success' | 'partial' | 'failed',
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status })
    .eq('id', logId)
    .eq('account_id', accountId)
}

/** Explain why a parked run ended without touching its status. */
async function setLogError(logId: string | null, accountId: string, errorMessage: string) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ error_message: errorMessage })
    .eq('id', logId)
    .eq('account_id', accountId)
}

/** Settles a run. One that account_transition expired meanwhile stays expired. */
async function markPending(
  id: string,
  accountId: string,
  status: 'done' | 'failed' | 'expired',
) {
  const db = supabaseAdmin()
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await db
      .from('automation_pending_executions')
      .update({ status })
      .eq('id', id)
      .eq('account_id', accountId)
      .in('status', ['pending', 'running'])
    if (!error) return
    console.error('[automations] settle run failed:', error.code)
  }
  // A running run with no claim time is never requeued, so it is not replayed.
  const { error } = await db
    .from('automation_pending_executions')
    .update({ claimed_at: null })
    .eq('id', id)
    .eq('account_id', accountId)
    .eq('status', 'running')
  if (error) console.error('[automations] claim release failed:', error.code)
}
