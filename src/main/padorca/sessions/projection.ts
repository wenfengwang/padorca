import { createHash } from 'node:crypto'
import {
  messageIdFrom,
  type InputItem,
  type Item,
  type Session,
  type Stamp,
  type TurnHead
} from '@paddockai/server'
import type { AgentSessionLatestTurn } from '../../../shared/agent-session/agent-session-wire'
import type {
  AgentJournalItemBody,
  AgentJournalRenderItem,
  AgentJournalSubmission,
  AgentJournalTurnLifecycle
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import { agentSessionSendBodyFingerprint } from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import type { RuntimeContext } from '../context'
import { inputBlocks } from './attachment-reads'
import { questionBody } from './questions'

// One immutable Paddock session is the sole writer for its entire Orca journal epoch.
export const FENCE = 1

export function messageId(
  ctx: RuntimeContext,
  nativeId: string,
  clientId: string,
  kind = 'send'
): string {
  const seed = JSON.stringify([
    'padorca',
    ctx.userId,
    ctx.projectId,
    ctx.agentId,
    nativeId,
    kind,
    clientId
  ])
  return messageIdFrom(createHash('sha256').update(seed).digest('hex'))
}

export function time(stamp: Stamp, fallback: number): number {
  const at = stamp.recordedAt ?? stamp.occurredAt
  return at ? Date.parse(at) : fallback
}

export function lifecycle(
  turn: NonNullable<Session['summary']['lastTurn']>,
  fallback: number
): AgentJournalTurnLifecycle {
  const startedAt = time(turn.startedAt, fallback)
  const base = {
    turnId: turn.id,
    startedAt,
    ...(turn.endedAt ? { completedAt: time(turn.endedAt, startedAt) } : {})
  }
  switch (turn.state) {
    case 'running':
      return { ...base, state: 'running' }
    case 'completed':
      return { ...base, state: 'completed', outcome: 'success' }
    case 'failed':
      return { ...base, state: 'completed', outcome: 'failure' }
    case 'stopped':
      return { ...base, state: 'interrupted', outcome: 'cancellation' }
    case 'interrupted':
    case 'killed':
      return { ...base, state: 'interrupted' }
    case 'unknown':
      break
  }
  return { ...base, state: 'unverifiable' }
}

export function latestTurn(session: Session): AgentSessionLatestTurn | null {
  const turn = session.summary.lastTurn
  if (!turn) {
    return null
  }
  const observedAt = time(turn.startedAt, Date.parse(session.createdAt))
  return { itemId: turn.id, observedAt, turn: lifecycle(turn, observedAt) }
}

export function currentWork(session: Session) {
  return {
    latestTurn: latestTurn(session),
    working: session.summary.running || session.summary.queued > 0,
    actionablePromptIds: session.summary.pendingQuestions.map(({ id }) => id)
  }
}

function outputOf(value: unknown, truncated: boolean) {
  const head = typeof value === 'string' ? value : JSON.stringify(value)
  return {
    head,
    byteLength: Buffer.byteLength(head),
    digest: createHash('sha256').update(head).digest('hex'),
    truncated
  }
}

function bodyOf(ctx: RuntimeContext, nativeId: string, item: Item): AgentJournalItemBody | null {
  switch (item.kind) {
    case 'input': {
      const { message } = item
      if (message.kind === 'user.stop') {
        return null
      }
      if (message.kind === 'user.compact') {
        return { kind: 'status', text: 'Context compaction requested' }
      }
      return {
        kind: 'message',
        role: message.kind === 'system' ? 'system' : 'user',
        blocks: inputBlocks(ctx, nativeId, item)
      }
    }
    case 'text':
    case 'reasoning':
      if (item.state === 'superseded') {
        return null
      }
      return {
        kind: 'message',
        role: item.kind === 'text' ? 'assistant' : 'reasoning',
        blocks: [{ type: 'text', text: item.text }],
        ...(item.state === 'streaming'
          ? { state: 'running' }
          : item.state === 'complete'
            ? { state: 'completed' }
            : {})
      }
    case 'tool_call':
      return {
        kind: 'tool-call',
        callId: item.id,
        name: item.rawName || item.tool,
        input: item.input,
        state:
          item.state === 'running'
            ? 'running'
            : item.state === 'done' && !item.result?.isError
              ? 'completed'
              : 'failed',
        ...(item.state === 'unfinished' ? { endedAs: 'interrupted' } : {}),
        ...(item.result
          ? { output: outputOf(item.result.output, false) }
          : item.progress != null
            ? { output: outputOf(item.progress, true) }
            : {})
      }
    case 'question':
      return questionBody(item)
    case 'error':
      return { kind: 'status', text: item.message || item.errorType }
    case 'compaction':
    case 'harness_fact':
    case 'plan':
    case 'task':
    case 'thread':
      break
  }
  return null
}

function clientMessageId(ctx: RuntimeContext, nativeId: string, item: InputItem): string {
  const id = item.message.metadata.padorcaClientMessageId
  return item.actor.kind === 'user' &&
    item.actor.id === ctx.userId &&
    typeof id === 'string' &&
    id.length <= 512 &&
    messageId(ctx, nativeId, id) === item.id
    ? id
    : item.id
}

export type Projected = { row: AgentJournalRenderItem; submission?: AgentJournalSubmission }

export function projectItem(
  ctx: RuntimeContext,
  nativeId: string,
  item: Item,
  sequence: number,
  revision = 1,
  kickoffId?: string
): Projected | null {
  const body = bodyOf(ctx, nativeId, item)
  if (!body) {
    return null
  }
  const observedAt = time(item.at, Date.now())
  const row: AgentJournalRenderItem = {
    itemId: item.id,
    sequence,
    observedAt,
    body,
    revision: item.kind === 'question' ? (item.state === 'pending' ? 1 : 2) : revision,
    turnScope: item.turnId ? { kind: 'turn', turnItemId: item.turnId } : { kind: 'thread' }
  }
  if (item.kind !== 'input' || item.message.kind !== 'user.text') {
    return { row }
  }
  const kickoff =
    item.id === kickoffId && item.actor.kind === 'user' && item.actor.id === ctx.userId
  if (kickoff && body.kind === 'message') {
    body.origin = 'bot-created'
  }
  const id = kickoff ? item.id : clientMessageId(ctx, nativeId, item)
  row.itemId = agentJournalSubmissionKey(id)
  const rejected = item.state === 'cancelled' || item.state === 'refused'
  const original = item.message.metadata.padorcaBodyFingerprint
  // The outbox fingerprint covers the uploaded refs, not the read-only history refs.
  const payloadFingerprint =
    id !== item.id &&
    item.attachments.length &&
    typeof original === 'string' &&
    /^[a-f0-9]{64}$/.test(original)
      ? original
      : agentSessionSendBodyFingerprint(nativeId, body)
  return {
    row,
    submission: {
      clientMessageId: id,
      fence: FENCE,
      payloadFingerprint,
      dispatchState: rejected ? 'rejected' : item.state === 'accepted' ? 'accepted' : 'pending',
      providerItemId: item.state === 'accepted' ? item.id : null,
      submittedAt: observedAt,
      submittedSequence: sequence,
      resolvedAt: null,
      reason: rejected ? item.state : null
    }
  }
}

export function projectTurn(
  turn: TurnHead,
  sequence: number,
  revision = 1,
  userItemId?: string
): AgentJournalRenderItem {
  const observedAt = time(turn.startedAt, Date.now())
  return {
    itemId: turn.id,
    revision,
    sequence,
    observedAt,
    turnScope: { kind: 'thread' },
    body: {
      kind: 'turn',
      ...lifecycle(turn, observedAt),
      userItemId,
      durationMs: turn.stats?.durationMs ?? undefined
    }
  }
}
