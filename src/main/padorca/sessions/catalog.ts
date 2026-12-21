import { setTimeout as delay } from 'node:timers/promises'
import { PaddockConnectionError, PaddockError, type LayerConfigInput } from '@paddockai/server'
import type { AgentSessionAvailabilityFrame } from '../../../shared/agent-session/agent-discovery/agent-session-agent-availability'
import { z } from 'zod'
import type { AgentSessionAgentsResult } from '../../../shared/agent-session/agent-discovery/agent-session-registered-agents'
import type { AgentSessionModelCatalogResult } from '../../../shared/agent-session/agent-session-model-catalog-wire'
import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import type { AgentSessionModelOption } from '../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import type { ModelCatalogParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-params'
import type { RuntimeContext } from '../context'
import { resolveWorkspace } from '../workspace'
import { nativeAgent, openChat, unsupported } from './access'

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

export async function options(
  ctx: RuntimeContext,
  nativeId: string
): Promise<AgentSessionOptionsResult> {
  const { session } = await openChat(ctx, nativeId)
  const { model, effort, speed } = session.config
  const models = await modelOptions(ctx, model)
  return {
    current: {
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

const choices = z.strictObject({
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  fastMode: z.enum(['false', 'true']).optional(),
  serviceTier: z.enum(['default', 'fast']).optional(),
  interactionMode: z.literal('default').optional()
})

export function sessionConfig(
  input: Record<string, string>,
  agent?: string | null
): Pick<LayerConfigInput, 'model' | 'effort' | 'speed'> {
  const parsed = choices.safeParse(input)
  if (!parsed.success) {
    return unsupported()
  }
  const { model, effort, fastMode, serviceTier } = parsed.data
  const fast = fastMode === 'true' || serviceTier === 'fast'
  if (
    (serviceTier && fastMode && (serviceTier === 'fast') !== (fastMode === 'true')) ||
    (agent === 'pi' && fast)
  ) {
    unsupported()
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode || serviceTier ? { speed: fast ? 'fast' : 'standard' } : {})
  }
}
