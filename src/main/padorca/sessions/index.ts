import type { z } from 'zod'
import { AI_VAULT_RUNTIME_CAPABILITY } from '../../../shared/ai-vault/contracts/ai-vault-runtime-capabilities'
import type { RuntimeCapability } from '../../../shared/remote-runtime/protocol/protocol-version'
import {
  AttachmentReadParams,
  AttachmentTextReadParams,
  AttachmentUploadAppendParams,
  AttachmentUploadIdParams,
  AttachmentUploadStartParams
} from '../../../shared/rpc-contract/structured-agent-session/agent-session-attachment-params'
import { CurrentRequestsParams } from '../../../shared/rpc-contract/structured-agent-session/agent-session-current-requests-params'
import {
  AgentsParams,
  AvailabilityParams,
  CancelParams,
  CreateIntentParams,
  CreateSupportParams,
  HistoryParams,
  HoldParams,
  ModelCatalogParams,
  OptionsParams,
  RespondParams,
  RevealParams,
  SendParams,
  SetOptionParams
} from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-params'
import { RespondToQuestionParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-question-params'
import { RenameParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-rename-params'
import { SendRecordedParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-send-recorded-params'
import { RuntimeError, type RuntimeCall, type RuntimeContext, type RuntimeStream } from '../context'
import { sessionSubscription } from '../transport/subscriptions'
import { openChat, unsupported } from './access'
import { readUpload, readUploadChunk } from './attachment-reads'
import { abortUpload, appendUpload, commitUpload, startUpload } from './attachments'
import { agents, modelCatalog, options, supports, watchAvailability } from './catalog'
import { answer, cancel, rename, setOption } from './controls'
import { history, sendRecorded, subscribe } from './history'
import { closeSessionTab, creationDirectory, reveal, watchSessionTabs } from './inventory'
import { create, send, verify } from './mutations'
import { currentRequests } from './questions'
import { listWorkspaceHistory } from './workspace-history'

export { initSessions } from './access'
export { listSessionAgents } from './catalog'
export {
  closeSessionTab,
  listSessionInventory,
  listSessionTabs,
  watchSessionTabs
} from './inventory'

export const sessionCapabilities: RuntimeCapability[] = [
  AI_VAULT_RUNTIME_CAPABILITY,
  'agent-session.structured.v1',
  'agent-session.structured.claude.v1',
  'agent-session.structured.client-launch-mode.v1',
  'agent-session.structured.registered-agents.v1',
  'agent-session.structured.availability.v1',
  'agent-session.structured.reveal.v1',
  'agent-session.structured.rename.v1',
  'agent-session.create-options.v1',
  'agentSession.create.options-mode.v1',
  'agent-session.permission-modes.v1',
  'agent-session.permission-own.v1',
  'agentSession.create.tab-id.v1',
  'agentSession.create.message.v1',
  'agent-session.send-recorded.v1',
  'agent-session.attachments.v1',
  'native-chat.text-attachment-read.v1',
  'agent-session.subscribe-installs-host.v1',
  'agent-session.status-feed.v1',
  'agent-session.turn-item.v1',
  'agent-session.question-answers.v1',
  'agent-session.conversation-stop.v1',
  'agent-session.prompt-cancel.v1'
]

function parse<T>(schema: z.ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params)
  if (!result.success) {
    throw new RuntimeError('invalid_argument', 'Invalid structured chat request.')
  }
  return result.data
}

function call<T>(
  schema: z.ZodType<T>,
  handler: (ctx: RuntimeContext, params: T) => Promise<unknown>
): RuntimeCall {
  return async (ctx, params) => handler(ctx, parse(schema, params))
}

export const sessionCalls: Record<string, RuntimeCall> = {
  'aiVault.listSessions': listWorkspaceHistory,
  'agentSessionAttachment.uploadStart': call(AttachmentUploadStartParams, startUpload),
  'agentSessionAttachment.uploadAppend': call(AttachmentUploadAppendParams, appendUpload),
  'agentSessionAttachment.uploadCommit': call(AttachmentUploadIdParams, commitUpload),
  'agentSessionAttachment.uploadAbort': call(AttachmentUploadIdParams, abortUpload),
  'agentSessionAttachment.read': call(AttachmentReadParams, readUpload),
  'agentSessionAttachment.readTextChunk': call(AttachmentTextReadParams, readUploadChunk),
  'agentSession.agents': call(AgentsParams, agents),
  'agentSession.createSupport': call(CreateSupportParams, async (ctx, params) => {
    if (params.resumeFrom || !(await supports(ctx, params.agent))) {
      return { supported: false, reason: 'agent' }
    }
    if (!(await creationDirectory(ctx, params.worktree))) {
      return { supported: false, reason: 'workspace-access' }
    }
    return { supported: true }
  }),
  'agentSession.create': call(CreateIntentParams, create),
  'agentSession.options': call(OptionsParams, (ctx, { sessionId }) => options(ctx, sessionId)),
  'agentSession.modelCatalog': call(ModelCatalogParams, modelCatalog),
  'agentSession.setOption': call(SetOptionParams, setOption),
  'agentSession.history': call(HistoryParams, history),
  'agentSession.hold': call(HoldParams, async (ctx, { sessionId }) => {
    await openChat(ctx, sessionId)
    return { held: true as const }
  }),
  'agentSession.release': call(HoldParams, async (ctx, { sessionId }) => {
    await openChat(ctx, sessionId)
    return { released: true as const }
  }),
  'agentSession.currentRequests': call(CurrentRequestsParams, currentRequests),
  'agentSession.send': call(SendParams, send),
  'agentSession.sendRecorded': call(SendRecordedParams, (ctx, { sessionId, clientMessageId }) =>
    sendRecorded(ctx, sessionId, clientMessageId)
  ),
  'agentSession.cancel': call(CancelParams, cancel),
  'agentSession.respondToQuestion': call(RespondToQuestionParams, answer),
  'agentSession.respondToApproval': call(RespondParams, async (ctx, { envelope, ...params }) => {
    verify(envelope, 'agentSession.respondTo:approval', params)
    await openChat(ctx, envelope.sessionId)
    // The SDK exposes questions, never a tool approval id or decision endpoint.
    return unsupported()
  }),
  'agentSession.reveal': call(RevealParams, (ctx, params) =>
    params.botLinkTarget ? unsupported() : reveal(ctx, params.sessionId)
  ),
  'agentSession.rename': call(RenameParams, rename),
  'agentSession.close': call(OptionsParams, async (ctx, { sessionId }) => {
    await closeSessionTab(ctx, sessionId)
    return { ok: true }
  })
}

export const sessionStreams: Record<string, RuntimeStream> = {
  'agentSession.subscribe': (ctx, params, emit) => {
    const subscription = sessionSubscription(params, emit)
    return subscribe(ctx, subscription.sessionId, subscription.emit)
  },
  'agentSession.subscribeAvailability': async (ctx, params, emit) => {
    parse(AvailabilityParams, params)
    await watchAvailability(ctx, emit)
  },
  'agentSession.subscribeStatus': (ctx, _params, emit) => watchSessionTabs(ctx, emit)
}
