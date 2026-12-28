import { createHash } from 'node:crypto'
import type {
  PendingQuestion,
  Question,
  Session,
  SessionQuestionAskedItem
} from '@paddockai/server'
import type {
  AgentJournalQuestion,
  AgentJournalQuestionItem,
  AgentJournalRenderItem
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_SESSION_CURRENT_REQUESTS_CLIENT_CAPABILITY } from '../../../shared/agent-session/requests/agent-session-current-requests-capability'
import type {
  AgentSessionCurrentRequestsMarker,
  AgentSessionCurrentRequestsPiece,
  AgentSessionCurrentRequestsRead
} from '../../../shared/agent-session/requests/agent-session-current-requests-wire'
import { encodeAgentSessionQuestionAnswers } from '../../../shared/agent-session/requests/prompts/agent-session-question-answer'
import type { RuntimeContext } from '../context'
import { openChat } from './access'

function question(input: Question): AgentJournalQuestion {
  return {
    id: input.id,
    question: input.prompt,
    header: input.header ?? undefined,
    options: input.options.map(({ id, label, description }) => ({
      id,
      label,
      description: description ?? undefined
    })),
    multiSelect: input.multiSelect,
    ...(input.freeText ? { freeTextQuestionId: input.id, freeTextInput: { multiline: true } } : {})
  }
}

export function questionBody(
  item: PendingQuestion | SessionQuestionAskedItem
): AgentJournalQuestionItem {
  const result = 'state' in item ? item : undefined
  const questions = ('data' in item ? item.data : item).questions.map(question)
  const answers =
    result?.answer &&
    Object.entries(result.answer.answers).map(([questionId, answer]) => ({
      questionId,
      optionIds: answer.optionIds,
      ...(answer.text === undefined ? {} : { other: answer.text })
    }))
  const at = result?.answer?.at.recordedAt ?? result?.answer?.at.occurredAt
  return {
    kind: 'question',
    question: questions[0]?.question ?? '',
    options: questions[0]?.options ?? [],
    questions,
    resolution: {
      state:
        !result || result.state === 'pending'
          ? 'pending'
          : result.state === 'answered'
            ? 'resolved'
            : 'cancelled',
      selectedOptionId: answers ? encodeAgentSessionQuestionAnswers(answers) : null,
      ...(answers ? { answers } : {}),
      // Paddock identifies the actor, not the device Orca's receipt would name.
      resolvedBy: null,
      resolvedAt: at ? Date.parse(at) : null,
      ...(result?.state === 'dismissed' ? { cancelCause: 'dismissed' } : {})
    }
  }
}

export function requestsMarker(
  sessionId: string,
  session: Session
): AgentSessionCurrentRequestsMarker {
  const hash = createHash('sha256')
    .update(JSON.stringify([session.id, session.summary.pendingQuestions]))
    .digest('hex')
  const version = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  return {
    contract: AGENT_SESSION_CURRENT_REQUESTS_CLIENT_CAPABILITY,
    sessionId,
    epoch: session.id,
    owner: session.agentId,
    publisher: version,
    revision: 1,
    version
  }
}

export async function currentRequests(
  ctx: RuntimeContext,
  params: AgentSessionCurrentRequestsRead
): Promise<AgentSessionCurrentRequestsPiece> {
  const { session } = await openChat(ctx, params.sessionId)
  const marker = requestsMarker(params.sessionId, session)
  if (marker.version !== params.version) {
    return { marker, restart: true, json: '', nextCursor: null }
  }
  const prompts = session.summary.pendingQuestions.map(
    (pending, index): AgentJournalRenderItem => ({
      itemId: pending.id,
      revision: 1,
      sequence: index + 1,
      observedAt: Date.parse(session.summary.lastActivityAt),
      turnScope: { kind: 'turn', turnItemId: pending.turnId },
      body: questionBody(pending)
    })
  )
  const start = params.cursor ?? 0
  const value = JSON.stringify(prompts)
  const end = start + 64 * 1024
  return { marker, json: value.slice(start, end), nextCursor: end < value.length ? end : null }
}
