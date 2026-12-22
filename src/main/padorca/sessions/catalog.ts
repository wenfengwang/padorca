import { setTimeout as delay } from 'node:timers/promises'
import {
  PaddockConnectionError,
  PaddockError,
  type LayerConfigInput,
  type Session
} from '@paddockai/server'
import type { AgentSessionAvailabilityFrame } from '../../../shared/agent-session/agent-discovery/agent-session-agent-availability'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { AgentSessionAgentsResult } from '../../../shared/agent-session/agent-discovery/agent-session-registered-agents'
import type { AgentSessionModelCatalogResult } from '../../../shared/agent-session/agent-session-model-catalog-wire'
import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import type { AgentSessionModelOption } from '../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import type { ModelCatalogParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-params'
import type { RuntimeContext } from '../context'
import { resolveWorkspace } from '../workspace'
import { canSetPermission, checked, nativeAgent, openChat, unsupported } from './access'

export async function listSessionAgents(ctx: RuntimeContext) {
  const inventory = await ctx.agent.harnesses({ signal: ctx.signal })
  return inventory.harnesses
    .map(({ harness }) => nativeAgent(harness, ctx.clientCapabilities))
    .filter((agent) => agent !== null)
}

// A harness runs chats, not a terminal CLI. The SDK has a probe but no harness-list watch.
export async function watchAvailability(
  ctx: RuntimeContext,
  emit: (frame: AgentSessionAvailabilityFrame) => void
): Promise<void> {
  let previous: string | undefined
  let available: string[] = []
  const { signal } = ctx
  while (!signal.aborted) {
    let state: 'available' | 'unknown' = 'available'
    try {
      available = await listSessionAgents(ctx)
    } catch (error) {
      if (signal.aborted) {
        return
      }
      if (!PaddockConnectionError.is(error) && !(PaddockError.is(error) && error.retryable)) {
        throw error
      }
      state = 'unknown'
    }
    const key = JSON.stringify([state, available])
    if (previous !== key && !signal.aborted) {
      emit({
        type: 'availability',
        agents: available.map((agent) => ({ agent, state, chatProgram: state }))
      })
      previous = key
    }
    try {
      await delay(state === 'available' ? 60_000 : 5_000, undefined, { signal })
    } catch (error) {
      if (signal.aborted) {
        return
      }
      throw error
    }
    await ctx.authorize(signal)
  }
}

export async function agents(ctx: RuntimeContext): Promise<AgentSessionAgentsResult> {
  const available = await listSessionAgents(ctx)
  return {
    agents: available.map((agent) => ({
      agent,
      capabilities: {
        rewind: false,
        compact: false,
        threadGoal: false,
        contextUsage: false,
        imagePrompts: false,
        steering: 'inject',
        approvalEnforcement: 'provider'
      }
    }))
  }
}

export async function supports(ctx: RuntimeContext, agent: string) {
  return (await listSessionAgents(ctx)).some((available) => available === agent)
}

async function modelOptions(
  ctx: RuntimeContext,
  selected: string | null
): Promise<AgentSessionModelOption[]> {
  const catalog = await ctx.agent.models({ limit: 200 }, { signal: ctx.signal }).all()
  return catalog.map(({ name }) => ({
    id: name,
    label: name,
    isDefault: name === selected,
    efforts: [],
    effortsKnown: false
  }))
}

export async function modelCatalog(
  ctx: RuntimeContext,
  params: z.infer<typeof ModelCatalogParams>
): Promise<AgentSessionModelCatalogResult> {
  if (params.savedOnly) {
    return unsupported()
  }
  if (params.worktree) {
    await resolveWorkspace(ctx, params.worktree)
  }
  const chat = params.sessionId ? await openChat(ctx, params.sessionId) : undefined
  if (
    chat ? nativeAgent(chat.session.harness) !== params.agent : !(await supports(ctx, params.agent))
  ) {
    return unsupported()
  }
  const models = await modelOptions(ctx, chat?.session.config.model ?? null)
  return { origin: 'probe', models, fetchedAt: Date.now() }
}

export function permissionChoice(mode: LayerConfigInput['permissionMode']) {
  switch (mode) {
    case 'workspace':
      return 'own'
    case 'auto':
      return 'auto'
    case 'bypass':
      return 'full-access'
    case undefined:
    case null:
      return undefined
  }
}

export async function options(
  ctx: RuntimeContext,
  nativeId: string
): Promise<AgentSessionOptionsResult> {
  const chat = await openChat(ctx, nativeId)
  const view = await chat.handle.view({ turns: 1 }, { signal: ctx.signal })
  const session = checked(ctx, view, chat.session)
  const { model, effort, speed, permissionMode } = session.config
  const reported = permissionChoice(session.live?.facts.permissionMode)
  const models = await modelOptions(ctx, model)
  return {
    sessionNeverStarted: session.summary.lastTurn === null,
    current: {
      // With no desired mode or report, both adapters start in bypass, not workspace.
      permissionMode:
        session.harness === 'pi'
          ? 'full-access'
          : (permissionChoice(permissionMode) ?? reported ?? 'full-access'),
      reportedPermissionMode: reported ?? null,
      ...(canSetPermission(ctx, nativeId, session) ? {} : { permissionModeReadOnly: true }),
      model: model ?? undefined,
      effort: effort ?? undefined,
      ...(speed && session.harness !== 'pi' ? { fastMode: speed === 'fast' } : {})
    },
    models,
    listedModelIds: models.map((item) => item.id),
    acceptsImages: false,
    steering: 'inject',
    forkSupport: 'unsupported',
    conversationCommands: []
  }
}

export function checkSendOptions(session: Session, input: Record<string, string>): void {
  const selection = sessionConfig(input, nativeAgent(session.harness))
  const { model, effort, speed, permissionMode } = session.config
  if (
    (selection.permissionMode && selection.permissionMode !== permissionMode) ||
    (selection.model && selection.model !== model) ||
    (selection.effort && selection.effort !== effort) ||
    (selection.speed && selection.speed !== (speed ?? 'standard'))
  ) {
    unsupported()
  }
}

const choices = lazyZodSchema(() =>
  z.strictObject({
    model: z.string().trim().min(1).max(256).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    fastMode: z.enum(['false', 'true']).optional(),
    serviceTier: z.enum(['default', 'fast']).optional(),
    interactionMode: z.literal('default').optional(),
    permissionMode: z.enum(['own', 'auto', 'full-access']).optional()
  })
)

export function sessionConfig(
  input: Record<string, string>,
  agent?: string | null
): Pick<LayerConfigInput, 'model' | 'effort' | 'speed' | 'permissionMode'> {
  const parsed = choices.safeParse(input)
  if (!parsed.success) {
    return unsupported()
  }
  const { model, effort, fastMode, serviceTier, permissionMode } = parsed.data
  const fast = fastMode === 'true' || serviceTier === 'fast'
  if (
    (serviceTier && fastMode && (serviceTier === 'fast') !== (fastMode === 'true')) ||
    (agent === 'pi' && (fast || (permissionMode && permissionMode !== 'full-access')))
  ) {
    unsupported()
  }
  const modes = { own: 'workspace', auto: 'auto', 'full-access': 'bypass' } as const
  return {
    ...(permissionMode ? { permissionMode: modes[permissionMode] } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode || serviceTier ? { speed: fast ? 'fast' : 'standard' } : {})
  }
}
