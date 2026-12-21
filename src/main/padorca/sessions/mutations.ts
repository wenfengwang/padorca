import { PaddockError, type Session, type SessionSnapshot } from '@paddockai/server'
import type { z } from 'zod'
import type {
  AgentSessionAttachResult,
  AgentSessionMutationEnvelope,
  AgentSessionMutationResult,
  AgentSessionSendResult
} from '../../../shared/agent-session/agent-session-wire'
import { AGENT_SESSION_FAILURE_COPY } from '../../../shared/agent-session/failures/agent-session-failure-copy'
import type { AgentJournalSubmission } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  structuredAgentSessionCreateFingerprint,
  structuredAgentSessionPayloadFingerprint
} from '../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { agentSessionSendFields } from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import type {
  CreateIntentParams,
  SendParams
} from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-core-params'
import type { SendBody } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { publishTabsChanged } from '../bootstrap/tab-changes'
import { botSession } from '../bots/store'
import { RuntimeError, type RuntimeContext } from '../context'
import {
  asUser,
  conflict,
  nativeAgent,
  onAgent,
  openChat,
  reserveChat,
  sessionHarness,
  snapshot,
  unavailable,
  unsupported,
  type OpenChat
} from './access'
import { sessionConfig, supports } from './catalog'
import { recordedInput, tailPage } from './history'
import { creationDirectory, requireWorkspace } from './inventory'
import { FENCE, messageId, projectItem } from './projection'

export function verify(
  envelope: AgentSessionMutationEnvelope,
  method: string,
  fields: Record<string, unknown>
): void {
  if (
    envelope.expectedRuntimeFence !== FENCE ||
    envelope.payloadFingerprint !==
      structuredAgentSessionPayloadFingerprint({ method, sessionId: envelope.sessionId, fields })
  ) {
    conflict()
  }
}

export function receipt<T>(
  epoch: string,
  value: T,
  sequence = 0,
  replayed = false
): AgentSessionMutationResult<T> {
  return { ok: true, replayed, fence: FENCE, cursor: { epoch, sequence }, value }
}

function message(
  ctx: RuntimeContext,
  nativeId: string,
  clientMessageId: string,
  body: z.infer<typeof SendBody>
) {
  const [block] = body.blocks
  if (body.skills || body.blocks.length !== 1 || block?.type !== 'text') {
    return unsupported()
  }
  if (!block.text.trim()) {
    throw new RuntimeError('invalid_argument', 'The message cannot be empty.')
  }
  return {
    messageId: messageId(ctx, nativeId, clientMessageId),
    text: block.text,
    metadata: { padorcaClientMessageId: clientMessageId }
  }
}

function duplicate(error: unknown) {
  return (
    PaddockError.is(error) &&
    (error.code === 'message_id_exists' || error.reason === 'message_id_exists')
  )
}

async function confirmed(
  ctx: RuntimeContext,
  chat: OpenChat,
  view: SessionSnapshot,
  sent: ReturnType<typeof message>
): Promise<AgentJournalSubmission> {
  const input = await recordedInput(ctx, chat, view, sent.messageId)
  if (!input) {
    throw new RuntimeError(
      'agent_session_operation_unknown',
      AGENT_SESSION_FAILURE_COPY.unconfirmed
    )
  }
  if (
    input.actor.kind !== 'user' ||
    input.actor.id !== ctx.userId ||
    input.message.text !== sent.text
  ) {
    conflict()
  }
  const submission = projectItem(ctx, chat.nativeId, input, 1)?.submission
  if (!submission || submission.clientMessageId !== sent.metadata.padorcaClientMessageId) {
    conflict()
  }
  delete submission.submittedSequence
  return submission
}

async function findCreation(ctx: RuntimeContext, externalId: string) {
  for await (const session of ctx.agent.sessions.list({ limit: 200 }, { signal: ctx.signal })) {
    if (onAgent(ctx, session) && session.externalId === externalId) {
      return session
    }
  }
  return null
}

export async function create(
  ctx: RuntimeContext,
  params: z.infer<typeof CreateIntentParams>
): Promise<AgentSessionMutationResult<AgentSessionAttachResult>> {
  const { envelope, firstMessage, agent, worktree } = params
  const nativeId = envelope.sessionId
  if (params.resumeFrom || params.forkFrom || params.tabPlacement) {
    return unsupported()
  }
  const fingerprint = structuredAgentSessionCreateFingerprint({ sessionId: nativeId, ...params })
  if (envelope.expectedRuntimeFence !== null || envelope.payloadFingerprint !== fingerprint) {
    conflict()
  }
  const config = sessionConfig({ ...params.options, ...firstMessage?.selection }, agent)
  const opening =
    firstMessage && message(ctx, nativeId, firstMessage.clientMessageId, firstMessage.body)
  const cwd = await creationDirectory(ctx, worktree)
  if (!cwd || !(await supports(ctx, agent))) {
    return unsupported()
  }
  const tabId = params.tabId ?? `agent-session:${nativeId}`
  const reservation = reserveChat(ctx, nativeId, tabId, fingerprint)
  const { chat, replayed } = await startSession(ctx, reservation, {
    nativeId,
    agent,
    cwd,
    config,
    opening
  })
  const view = await snapshot(ctx, chat)
  const page = tailPage(ctx, nativeId, view)
  const submission = opening ? await confirmed(ctx, chat, view, opening) : undefined
  reservation.bind(chat.session)
  publishTabsChanged(ctx)
  return receipt(
    view.id,
    {
      sessionId: nativeId,
      fence: FENCE,
      page,
      tabId,
      unconfirmedClientMessageIds: [],
      ...(submission ? { firstMessage: submission } : {})
    },
    page.window.nextCursor.sequence,
    replayed
  )
}

export async function startSession(
  ctx: RuntimeContext,
  { externalId, sessionId, retry }: ReturnType<typeof reserveChat>,
  input: {
    nativeId: string
    agent: string
    cwd: string
    config: ReturnType<typeof sessionConfig>
    opening?: { messageId: string; text: string; metadata: Record<string, unknown> }
    title?: string
  }
) {
  const { nativeId, agent, cwd, config, opening, title } = input
  let session: Session | null = sessionId
    ? (await openChat(ctx, nativeId)).session
    : retry
      ? await findCreation(ctx, externalId)
      : null
  let replayed = !!session
  if (!session) {
    const request = {
      externalId,
      harness: sessionHarness(agent, ctx.clientCapabilities),
      cwd,
      config,
      ...(title ? { metadata: { title } } : {})
    }
    try {
      const result = opening
        ? await ctx.agent.sessions.create({ ...request, message: opening }, asUser(ctx))
        : await ctx.agent.sessions.create(request, { ...asUser(ctx), idempotencyKey: externalId })
      if (opening && result.messageId !== opening.messageId) {
        conflict()
      }
      session = result.session
      replayed = !result.created
    } catch (error) {
      if (!opening || !duplicate(error)) {
        throw error
      }
      session = await findCreation(ctx, externalId)
      if (!session) {
        throw error
      }
      replayed = true
    }
  }
  if (
    !onAgent(ctx, session) ||
    !/^ses_[A-Za-z0-9_-]+$/.test(session.id) ||
    session.externalId !== externalId ||
    nativeAgent(session.harness, ctx.clientCapabilities) !== agent ||
    (session.cwd || '.') !== cwd
  ) {
    unavailable()
  }
  return { chat: { nativeId, handle: ctx.paddock.session(session.id), session }, replayed }
}

export async function send(
  ctx: RuntimeContext,
  params: z.infer<typeof SendParams>
): Promise<AgentSessionMutationResult<AgentSessionSendResult>> {
  const { envelope } = params
  const { sessionId, clientOperationId } = envelope
  verify(envelope, 'agentSession.send', agentSessionSendFields(params))
  const chat = await openChat(ctx, sessionId)
  const agent = nativeAgent(chat.session.harness)
  if (
    params.delivery ||
    params.targetSelection ||
    params.usageLimitContinuation ||
    params.usageLimitContinuationOfTurnItemId ||
    (params.optionsAgent && params.optionsAgent !== agent)
  ) {
    return unsupported()
  }
  const selection = sessionConfig({ ...params.options, ...params.selection }, agent)
  if (
    (selection.model && selection.model !== chat.session.config.model) ||
    (selection.effort && selection.effort !== chat.session.config.effort) ||
    (selection.speed && selection.speed !== (chat.session.config.speed ?? 'standard'))
  ) {
    return unsupported()
  }
  const home = botSession(ctx, chat.session)
  if (home && home.kickoffId === clientOperationId) {
    conflict()
  }
  const input = message(ctx, sessionId, clientOperationId, params.body)
  await requireWorkspace(ctx, chat.session)
  let replayed = false
  try {
    const sent = await chat.handle.send(input, asUser(ctx))
    if (sent.sessionId !== chat.session.id || sent.messageId !== input.messageId) {
      conflict()
    }
  } catch (error) {
    if (!duplicate(error)) {
      throw error
    }
    replayed = true
  }
  const view = await snapshot(ctx, chat)
  const submission = await confirmed(ctx, chat, view, input)
  const page = tailPage(ctx, sessionId, view)
  return receipt(
    view.id,
    { clientMessageId: clientOperationId, submission },
    page.window.nextCursor.sequence,
    replayed
  )
}

export async function sendRecorded(
  ctx: RuntimeContext,
  sessionId: string,
  clientMessageId: string
) {
  const chat = await openChat(ctx, sessionId)
  const input = await recordedInput(
    ctx,
    chat,
    await snapshot(ctx, chat),
    messageId(ctx, sessionId, clientMessageId)
  )
  return {
    recorded:
      input?.actor.kind === 'user' &&
      input.actor.id === ctx.userId &&
      input.message.metadata.padorcaClientMessageId === clientMessageId
  }
}
