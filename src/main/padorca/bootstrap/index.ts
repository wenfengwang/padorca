import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { BOTS_CREATE_RUNTIME_CAPABILITY } from '../../../shared/bot-runtime-capabilities'
import {
  MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
  RUNTIME_PROTOCOL_VERSION
} from '../../../shared/remote-runtime/protocol/protocol-version'
import type { RuntimeStatus } from '../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { PREFLIGHT_WORKSPACE_SCOPED_RUNTIME_CAPABILITY } from '../../../shared/remote-runtime/protocol/preflight-runtime-capabilities'
import { PreflightAgentDetection } from '../../../shared/rpc-contract/preflight/preflight-params'
import { formatZodError } from '../../runtime/rpc/rpc-argument-errors'
import { RuntimeError, type RuntimeCall, type RuntimeStream } from '../context'
import { sessionCapabilities } from '../sessions'
import { lookupWorkspace, workspaceCapabilities } from '../workspace'
import { preferenceCalls } from './preferences'
import { observeChanges } from './tab-changes'

export { initBootstrap } from './preferences'

// Paddock manages harnesses, never local provider CLI accounts, SSH targets, or a desktop window graph.
const emptyRoster = {
  accounts: [],
  activeAccountId: null,
  activeAccountIdsByRuntime: { host: null, wsl: {} }
}
const accounts = { claude: emptyRoster, codex: emptyRoster, rateLimits: null }

const detection = lazyZodSchema(() =>
  z.strictObject({ worktreeId: PreflightAgentDetection.shape.worktreeId })
)

// A permanent refusal, not a successful scan or an invitation to retry on focus.
const refuseSetup: RuntimeCall = async () => {
  throw new RuntimeError('forbidden', 'forbidden')
}

export const bootstrapCalls: Record<string, RuntimeCall> = {
  ...preferenceCalls,
  'status.get': async (ctx): Promise<RuntimeStatus> => ({
    runtimeId: ctx.agentId,
    headlessServer: true,
    rendererGraphEpoch: 0,
    graphStatus: 'unavailable',
    authoritativeWindowId: null,
    desktopWindowStatus: 'blocked',
    liveTabCount: 0,
    liveLeafCount: 0,
    runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
    minCompatibleRuntimeClientVersion: MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
    capabilities: [
      PREFLIGHT_WORKSPACE_SCOPED_RUNTIME_CAPABILITY,
      BOTS_CREATE_RUNTIME_CAPABILITY,
      ...sessionCapabilities,
      ...workspaceCapabilities
    ]
  }),
  'ssh.listTargetSummaries': async () => ({ targets: [] }),
  'ssh.listRemovedTargetLabels': async () => ({ labels: {} }),
  'accounts.list': async () => accounts,
  'repo.hooksCheck': refuseSetup,
  'repo.setupScriptImports': refuseSetup,
  'preflight.detectAgents': async (ctx, params) => {
    const request = detection.safeParse(params === undefined ? {} : params)
    if (!request.success) {
      throw new RuntimeError('invalid_argument', formatZodError(request.error))
    }
    if (request.data.worktreeId) {
      await lookupWorkspace(ctx, request.data.worktreeId)
    }
    return []
  }
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
    } else {
      signal.addEventListener('abort', () => resolve(), { once: true })
    }
  })
}

export const bootstrapStreams: Record<string, RuntimeStream> = {
  'runtime.clientEvents.subscribe': async (ctx, _params, emit) => {
    const stop = observeChanges(ctx, (event) => {
      if (event !== 'tabs') {
        emit(event)
      }
    })
    try {
      emit({ type: 'ready', subscriptionId: randomUUID() })
      await untilAborted(ctx.signal)
    } finally {
      stop()
    }
  },
  'accounts.subscribe': async (ctx, _params, emit) => {
    emit({ type: 'snapshot', snapshot: accounts })
    await untilAborted(ctx.signal)
  }
}
