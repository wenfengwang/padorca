import type { PendingQuestion, SendReceipt } from '@paddockai/server'
import type { z } from 'zod'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationResult,
  AgentSessionPromptResult
} from '../../../shared/agent-session/agent-session-wire'
import {
  agentSessionPromptQuestions,
  encodeAgentSessionQuestionAnswers,
  isValidAgentSessionQuestionAnswers,
  legacyAgentSessionQuestionAnswers
} from '../../../shared/agent-session/requests/prompts/agent-session-question-answer'
import type {
  CancelParams,
  SetOptionParams
} from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-core-params'
import type { RespondToQuestionParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-question-params'
import type { RenameParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-rename-params'
import { publishTabsChanged } from '../bootstrap/tab-changes'
import { botSession } from '../bots/store'
import { RuntimeError, type RuntimeContext } from '../context'
import {
  asUser,
  canSetPermission,
  checked,
  conflict,
  nativeAgent,
  openChat,
  unsupported,
  type OpenChat
} from './access'
import { sessionConfig } from './catalog'
import { requireWorkspace, titleOf } from './inventory'
import { receipt, verify } from './mutations'
import { messageId } from './projection'
import { questionBody } from './questions'

function prompt(
  chat: OpenChat,
  target: { itemId: string; expectedRevision: number }
): PendingQuestion {
  const pending = chat.session.summary.pendingQuestions.find(({ id }) => id === target.itemId)
  if (!pending || target.expectedRevision !== 1) {
    conflict()
  }
  return pending
}

function checkControl(chat: OpenChat, id: string, sent: SendReceipt) {
  if (sent.sessionId !== chat.session.id || sent.messageId !== id) {
    conflict()
  }
}

export async function answer(
  ctx: RuntimeContext,
  { envelope, ...params }: z.infer<typeof RespondToQuestionParams>
): Promise<AgentSessionMutationResult<AgentSessionPromptResult>> {
  verify(envelope, 'agentSession.respondTo:question', params)
  const chat = await openChat(ctx, envelope.sessionId)
  const pending = prompt(chat, params)
  const body = questionBody(pending)
  const answers = params.answers ?? legacyAgentSessionQuestionAnswers(body, params.optionId!)
  if (
    !answers ||
    answers.some((entry) => entry.attachments?.length) ||
    !isValidAgentSessionQuestionAnswers(agentSessionPromptQuestions(body), answers)
  ) {
    throw new RuntimeError('invalid_argument', 'The answer does not match the pending questions.')
  }
  await requireWorkspace(ctx, chat.session)
  const id = messageId(ctx, chat.nativeId, envelope.clientOperationId, 'answer')
  const sent = await chat.handle.answer(
    pending.id,
    {
      messageId: id,
      answers: Object.fromEntries(
        answers.map(({ questionId, optionIds, other }) => [
          questionId,
          { optionIds, ...(other === undefined ? {} : { text: other }) }
        ])
      )
    },
    asUser(ctx)
  )
  checkControl(chat, id, sent)
  return receipt(chat.session.id, {
    itemId: pending.id,
    revision: 2,
    resolution: {
      state: 'resolved',
      answers,
      selectedOptionId: encodeAgentSessionQuestionAnswers(answers),
      resolvedBy: null,
      resolvedAt: null
    }
  })
}

export async function cancel(
  ctx: RuntimeContext,
  { envelope, ...params }: z.infer<typeof CancelParams>
): Promise<AgentSessionMutationResult<AgentSessionCancelResult>> {
  verify(envelope, 'agentSession.cancel', params)
  const chat = await openChat(ctx, envelope.sessionId)
  if (params.scope || params.taskId) {
    return unsupported()
  }
  const { session } = chat
  const { turnId } = params
  const id = messageId(ctx, chat.nativeId, envelope.clientOperationId, 'cancel')
  if (params.prompt) {
    const pending = prompt(chat, params.prompt)
    if (turnId && pending.turnId !== turnId) {
      conflict()
    }
    checkControl(
      chat,
      id,
      await chat.handle.answer(pending.id, { messageId: id, dismiss: true }, asUser(ctx))
    )
  } else {
    const { lastTurn, running, queued } = session.summary
    if (turnId ? !running || lastTurn?.id !== turnId : !running && !queued) {
      return receipt(session.id, { turnId, cancelled: false })
    }
    checkControl(
      chat,
      id,
      await chat.handle.stop({ messageId: id, cancelQueued: !turnId }, asUser(ctx))
    )
  }
  return receipt(session.id, { turnId, cancelled: true })
}

export async function setOption(
  ctx: RuntimeContext,
  { envelope, ...params }: z.infer<typeof SetOptionParams>
) {
  verify(envelope, 'agentSession.setOption', params)
  const chat = await openChat(ctx, envelope.sessionId)
  const patch = sessionConfig({ [params.key]: params.value }, nativeAgent(chat.session.harness))
  if (!Object.keys(patch).length) {
    return unsupported()
  }
  if (patch.permissionMode) {
    if (!canSetPermission(ctx, chat.nativeId, chat.session)) {
      return unsupported()
    }
    const { running, queued, pendingQuestions } = chat.session.summary
    if (running || queued || pendingQuestions.length) {
      conflict()
    }
  }
  await requireWorkspace(ctx, chat.session)
  const idempotencyKey = messageId(ctx, chat.nativeId, envelope.clientOperationId, 'setOption')
  const layers = await chat.handle.config.update(patch, { ...asUser(ctx), idempotencyKey })
  if (
    patch.permissionMode &&
    (layers.session?.permissionMode !== patch.permissionMode ||
      layers.merged.permissionMode !== patch.permissionMode)
  ) {
    conflict()
  }
  return receipt(chat.session.id, params)
}

export async function rename(ctx: RuntimeContext, params: z.infer<typeof RenameParams>) {
  const chat = await openChat(ctx, params.sessionId)
  if (botSession(ctx, chat.session)) {
    return unsupported()
  }
  const prior = titleOf(chat.session) ?? null
  if (params.expectedName !== undefined || params.expectedNameSource !== undefined) {
    return unsupported()
  }
  if (params.legacyAlias && prior !== null) {
    return { name: prior, applied: false }
  }
  const title = params.name.trim()
  if (!title || title.length > 256) {
    throw new RuntimeError('invalid_argument', 'Invalid chat name.')
  }
  await requireWorkspace(ctx, chat.session)
  const session = checked(
    ctx,
    await chat.handle.update({ metadata: { title } }, asUser(ctx)),
    chat.session
  )
  const name = titleOf(session) ?? null
  publishTabsChanged(ctx)
  return { name, applied: name === title }
}
