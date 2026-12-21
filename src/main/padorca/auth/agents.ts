import type { DatabaseSync } from 'node:sqlite'
import { newAgentId, PaddockError, type Agent, type SandboxProvider } from '@paddockai/server'
import { z } from 'zod'
import type { PadorcaAccount, PadorcaSandboxProvider } from '../../../shared/padorca/account'
import type { Config } from './config'
import type { Identity } from './index'
import { RequestError } from './oauth'

const denied = () =>
  new RequestError(403, 'agent_unavailable', 'Select an accessible Paddock agent.')
export const isAgentId = (value: string) => /^agt_[\w-]{1,128}$/.test(value)

function summary(agent: Agent) {
  const name = agent.metadata.name
  return { id: agent.id, name: typeof name === 'string' && name.trim() ? name : agent.id }
}

function list(user: Identity, signal: AbortSignal) {
  return user.paddock.project(user.projectId).agents.list({ limit: 200 }, { signal }).all()
}

function isHost(user: Identity, id: string, agent: Agent) {
  return agent.id === id && agent.projectId === user.projectId && agent.metadata.app === 'padorca'
}

export async function account(user: Identity, signal: AbortSignal): Promise<PadorcaAccount> {
  const agents = (await list(user, signal)).filter(
    (agent) => agent.projectId === user.projectId && isAgentId(agent.id)
  )
  return {
    userId: user.userId,
    projectId: user.projectId,
    agents: agents.map(summary)
  }
}

export async function assertAgent(user: Identity, id: string, signal: AbortSignal) {
  if (!isAgentId(id)) {
    throw denied()
  }
  await user.authorize(signal)
  const agent = await user.paddock.agent(id).get({ signal })
  if (agent.id !== id || agent.projectId !== user.projectId) {
    throw denied()
  }
  user.assertLive()
}

function listProviders(user: Identity, signal: AbortSignal) {
  return user.paddock
    .project(user.projectId)
    .sandboxProviders.list({ limit: 200 }, { signal })
    .all()
}

export function createInitialHosts(db: DatabaseSync, config: Config) {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_initial_hosts (
    owner TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0
  ) STRICT`)
  const read = db.prepare(
    'SELECT agent_id, provider, ready FROM padorca_initial_hosts WHERE owner=?'
  )
  const reserve = db.prepare(
    'INSERT INTO padorca_initial_hosts(owner,agent_id,provider) VALUES (?,?,?)'
  )
  const confirm = db.prepare(
    'UPDATE padorca_initial_hosts SET ready=1 WHERE owner=? AND agent_id=?'
  )
  const provisioning = new Map<string, Promise<string>>()

  async function provision(owner: string, user: Identity, signal: AbortSignal) {
    const row = read.get(owner)
    const id = row ? String(row.agent_id) : newAgentId()
    if (row?.ready) {
      return id
    }
    if (row) {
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
        if (!isHost(user, id, existing) || existing.sandboxProvider !== row.provider) {
          throw denied()
        }
        confirm.run(owner, id)
        return id
      }
    }
    const provider = (await listProviders(user, signal)).find(
      (item) => item.scope === 'deployment' && item.default && item.kind !== 'ssh'
    )
    if (!provider?.id || (row && provider.id !== row.provider)) {
      throw new RequestError(
        409,
        'provider_unavailable',
        'No default sandbox provider is available.'
      )
    }
    await user.authorize(signal)
    signal.throwIfAborted()
    user.assertLive()
    if (!row) {
      reserve.run(owner, id, provider.id)
    }
    const agent = await user.paddock
      .project(user.projectId)
      .agents.create(
        { id, metadata: { app: 'padorca', name: 'Orca Server' }, sandboxProvider: provider.id },
        { signal, author: { id: user.userId }, idempotencyKey: id }
      )
    if (!isHost(user, id, agent) || agent.sandboxProvider !== provider.id) {
      throw denied()
    }
    confirm.run(owner, id)
    return id
  }

  function personalHost(user: Identity, signal: AbortSignal) {
    const preview = config.hostBinding
    if (preview?.userId === user.userId && preview.projectId === user.projectId) {
      throw denied()
    }
    const owner = JSON.stringify([config.issuer, user.userId, user.projectId])
    let pending = provisioning.get(owner)
    if (!pending) {
      pending = provision(owner, user, signal).finally(() => provisioning.delete(owner))
      provisioning.set(owner, pending)
    }
    return pending
  }

  return async function initialHost(user: Identity, signal: AbortSignal) {
    await user.authorize(signal)
    const id = user.boundAgentId ?? (await personalHost(user, signal))
    const agent = await user.paddock.agent(id).get({ signal })
    if (
      !isHost(user, id, agent) ||
      !(await list(user, signal)).some((item) => isHost(user, id, item))
    ) {
      throw denied()
    }
    await user.authorize(signal)
    return id
  }
}

function exclusive(provider: SandboxProvider) {
  return provider.scope === 'project' && provider.kind === 'ssh'
}

export async function providers(
  user: Identity,
  signal: AbortSignal
): Promise<PadorcaSandboxProvider[]> {
  const data = await listProviders(user, signal)
  const agents = data.some(exclusive) ? await list(user, signal) : []
  const held = new Set(
    agents.flatMap((agent) =>
      agent.projectId === user.projectId ? [agent.sandboxProvider, agent.sandbox.provider] : []
    )
  )
  return data.map((provider) => ({
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    scope: provider.scope,
    default: provider.default,
    inUse: exclusive(provider) && (provider.orphans.length > 0 || held.has(provider.id))
  }))
}

export async function createAgent(user: Identity, body: unknown, signal: AbortSignal) {
  const input = z
    .strictObject({
      name: z.string().trim().min(1).max(64),
      sandboxProvider: z.string().min(1).max(128)
    })
    .safeParse(body)
  if (!input.success) {
    throw new RequestError(400, 'invalid_agent', 'Provide an agent name and sandbox provider.')
  }
  const { name, sandboxProvider } = input.data
  if (!(await providers(user, signal)).some((item) => item.id === sandboxProvider && !item.inUse)) {
    throw new RequestError(409, 'provider_unavailable', 'Select an available sandbox provider.')
  }
  const agent = await user.paddock
    .project(user.projectId)
    .agents.create(
      { metadata: { app: 'padorca', name }, sandboxProvider },
      { signal, author: { id: user.userId } }
    )
  if (
    agent.projectId !== user.projectId ||
    !isAgentId(agent.id) ||
    agent.sandboxProvider !== sandboxProvider
  ) {
    throw denied()
  }
  return summary(agent)
}
