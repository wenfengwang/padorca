import type { DatabaseSync } from 'node:sqlite'
import { newAgentId, PaddockError, type Agent } from '@paddockai/server'
import type {
  PadorcaAccount,
  PadorcaHost,
  PadorcaSandboxProvider
} from '../../../shared/padorca/account'
import type { Config } from './config'
import type { Identity } from './index'
import { hostStore } from './host-store'
import { RequestError } from './oauth'

const denied = () =>
  new RequestError(403, 'agent_unavailable', 'Select an accessible Paddock agent.')
const unavailable = () =>
  new RequestError(409, 'provider_unavailable', 'No default sandbox provider is available.')
export const isAgentId = (value: string) => /^agt_[\w-]{1,128}$/.test(value)

function summary(agent: Agent): PadorcaHost {
  const name = agent.metadata.name
  return {
    id: agent.id,
    name: typeof name === 'string' && name.trim() ? name : agent.id,
    state: agent.sandbox.state
  }
}

function list(user: Identity, signal: AbortSignal) {
  return user.paddock.project(user.projectId).agents.list({ limit: 200 }, { signal }).all()
}

export async function providers(
  user: Identity,
  signal: AbortSignal
): Promise<PadorcaSandboxProvider[]> {
  const data = await user.paddock
    .project(user.projectId)
    .sandboxProviders.list({ limit: 200 }, { signal })
    .all()
  return data
    .filter((provider) => provider.scope === 'deployment' && provider.kind !== 'ssh')
    .map(({ id, name, kind, scope, default: isDefault }) => ({
      id,
      name,
      kind,
      scope,
      default: isDefault,
      inUse: false
    }))
}

export type Hosts = ReturnType<typeof createHosts>

export function createHosts(db: DatabaseSync, config: Config) {
  const { ownerOf, binding, history, byRequest, reserve, confirm, forget } = hostStore(db, config)
  const pending = new Map<string, Promise<unknown>>()

  async function serialize<T>(user: Identity, operation: () => Promise<T>): Promise<T> {
    const key = ownerOf(user)
    const task = (pending.get(key) ?? Promise.resolve()).then(operation, operation)
    pending.set(key, task)
    try {
      return await task
    } finally {
      if (pending.get(key) === task) {
        pending.delete(key)
      }
    }
  }

  function matches(user: Identity, id: string, agent: Agent) {
    const row = binding(user, id)
    return (
      row &&
      isAgentId(id) &&
      agent.id === id &&
      agent.projectId === user.projectId &&
      agent.metadata.app === 'padorca' &&
      (row.provider === null || row.provider === agent.sandboxProvider) &&
      agent.sandbox.scope === 'deployment' &&
      agent.sandbox.provider === agent.sandboxProvider
    )
  }

  async function assertAgent(user: Identity, id: string, signal: AbortSignal): Promise<Agent> {
    await user.authorize(signal)
    if (!isAgentId(id) || binding(user, id)?.phase !== 'ready') {
      throw denied()
    }
    const agent = await user.paddock.agent(id).get({ signal })
    signal.throwIfAborted()
    user.assertLive()
    if (!matches(user, id, agent)) {
      throw denied()
    }
    return agent
  }

  function initialId(user: Identity) {
    const owner = ownerOf(user)
    const row = byRequest.get(owner, 'initial')
    if (user.boundAgentId && binding(user, user.boundAgentId)) {
      return user.boundAgentId
    }
    return row && row.phase !== 'deleted' ? String(row.agent_id) : undefined
  }

  async function account(user: Identity, signal: AbortSignal): Promise<PadorcaAccount> {
    const owner = ownerOf(user)
    const agents: PadorcaHost[] = []
    for (const agent of await list(user, signal)) {
      if (matches(user, agent.id, agent)) {
        confirm.run(owner, agent.id)
        agents.push(summary(agent))
      }
    }
    const id = initialId(user)
    return {
      userId: user.userId,
      projectId: user.projectId,
      agents,
      initial:
        !history.get(owner) ||
        !!(
          id &&
          (binding(user, id)?.phase === 'pending' ||
            agents.some((agent) => agent.id === id && agent.state !== 'lost'))
        )
    }
  }

  async function provision(
    user: Identity,
    requestId: string,
    name: string,
    signal: AbortSignal,
    sandboxProvider?: string
  ) {
    const owner = ownerOf(user)
    const row = byRequest.get(owner, requestId)
    const id = row ? String(row.agent_id) : newAgentId()
    if (row) {
      if (
        row.requested_name !== name ||
        (sandboxProvider && row.provider !== sandboxProvider) ||
        !binding(user, id)
      ) {
        throw denied()
      }
      if (row.phase === 'ready') {
        return assertAgent(user, id, signal)
      }
      // A previous create may have committed without returning a response.
      const existing = await user.paddock
        .agent(id)
        .get({ signal })
        .catch((error: unknown) => {
          if (PaddockError.is(error) && error.status === 404 && error.code === 'not_found') {
            return null
          }
          throw error
        })
      if (existing) {
        if (!matches(user, id, existing)) {
          throw denied()
        }
        confirm.run(owner, id)
        return existing
      }
    }
    const provider = (await providers(user, signal)).find((item) =>
      sandboxProvider ? item.id === sandboxProvider : item.default
    )
    if (!provider?.id || (row && provider.id !== row.provider)) {
      throw unavailable()
    }
    await user.authorize(signal)
    signal.throwIfAborted()
    user.assertLive()
    if (!row) {
      reserve.run(owner, id, provider.id, requestId, name)
    }
    const agent = await user.paddock
      .project(user.projectId)
      .agents.create(
        { id, metadata: { app: 'padorca', name }, sandboxProvider: provider.id },
        { signal, author: { id: user.userId }, idempotencyKey: id }
      )
    if (!matches(user, id, agent)) {
      throw denied()
    }
    confirm.run(owner, id)
    return agent
  }

  function pairingTarget(user: Identity, requested: string | undefined, signal: AbortSignal) {
    return serialize(user, async () => {
      await user.authorize(signal)
      let id = requested ?? initialId(user)
      if (!id) {
        if (history.get(ownerOf(user))) {
          throw denied()
        }
        id = (await provision(user, 'initial', 'Orca Server', signal)).id
      } else if (!requested && binding(user, id)?.phase === 'pending') {
        await provision(user, 'initial', 'Orca Server', signal)
      }
      const agent = await assertAgent(user, id, signal)
      if (
        agent.sandbox.state === 'lost' ||
        !(await list(user, signal)).some((item) => item.id === id && matches(user, id, item))
      ) {
        throw denied()
      }
      await user.authorize(signal)
      return id
    })
  }

  function create(
    user: Identity,
    input: { requestId: string; name: string; sandboxProvider?: string },
    signal: AbortSignal
  ) {
    return serialize(user, async () => {
      await user.authorize(signal)
      const agent = await provision(
        user,
        input.requestId,
        input.name,
        signal,
        input.sandboxProvider
      )
      await user.authorize(signal)
      return summary(agent)
    })
  }

  function change(
    user: Identity,
    id: string,
    action: 'delete' | 'rebuild' | { name: string },
    signal: AbortSignal
  ) {
    return serialize(user, async () => {
      const current = await assertAgent(user, id, signal)
      await user.authorize(signal)
      signal.throwIfAborted()
      const agent = user.paddock.agent(id)
      const options = { signal, author: { id: user.userId } }
      if (action === 'delete') {
        await agent.delete(options)
        // Keep the owner's provisioning history even after their last host is gone.
        forget.run(ownerOf(user), id)
      } else if (action === 'rebuild') {
        if (current.sandbox.state !== 'lost') {
          throw new RequestError(409, 'not_lost', 'Only a lost sandbox can be rebuilt.')
        }
        await agent.recreateSandbox(options)
      } else {
        const updated = await agent.update({ metadata: { name: action.name } }, options)
        if (!matches(user, id, updated)) {
          throw denied()
        }
      }
      return { id }
    })
  }

  return { account, assertAgent, pairingTarget, create, change }
}
