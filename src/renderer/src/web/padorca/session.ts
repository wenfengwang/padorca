import type { PadorcaAccount } from '../../../../shared/padorca/account'
import type { StoredWebRuntimeEnvironment } from '../pairing/web-runtime-environment'
import { getActiveWebEnvironmentOrNull } from '../runtime/client/web-active-environment-ref'
import { isPadorca } from './mode'

export { isPadorca }

type AccountIdentity = Pick<PadorcaAccount, 'userId' | 'projectId'>

// Keep this document's owner through teardown, even when another tab changes the login.
let owner: AccountIdentity | null = null
let targets = new Map<string, string>()
let revoked = false
let account: PadorcaAccount | null = null
let privateOwner: string | undefined

export function getPadorcaAccount(): PadorcaAccount {
  if (!account || revoked) {
    throw new Error('No authenticated Paddock account.')
  }
  return account
}

export async function authenticate(signal: AbortSignal): Promise<PadorcaAccount | null> {
  if (revoked) {
    return null
  }
  const response = await fetch('/api/account', {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal
  })
  signal.throwIfAborted()
  if (response.status === 401 || response.status === 403) {
    revoked = true
    return null
  }
  if (!response.ok) {
    throw new Error('Could not load the Paddock account.')
  }
  const { userId, projectId, agents, initial }: PadorcaAccount = await response.json()
  signal.throwIfAborted()
  if (
    typeof userId !== 'string' ||
    !userId ||
    typeof projectId !== 'string' ||
    !projectId ||
    !Array.isArray(agents)
  ) {
    throw new Error('Invalid Paddock account.')
  }
  if (revoked || (owner && (owner.userId !== userId || owner.projectId !== projectId))) {
    revoked = true
    return null
  }
  const allowed = new Map<string, string>()
  for (const { id, state } of agents) {
    if (typeof id === 'string' && id && state !== 'lost') {
      allowed.set(runtimeEndpoint(id), id)
    }
  }
  owner ??= { userId, projectId }
  targets = allowed
  account = { ...owner, agents, initial }
  return account
}

export function runtimeEndpoint(agentId: string): string {
  const url = new URL('/api/runtime', location.origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('agentId', agentId)
  return url.href
}

export function hasRuntimeAccess(): boolean {
  return !isPadorca || (!revoked && targets.size > 0)
}

export function isAllowedRuntimeEndpoint(endpoint: string): boolean {
  return !isPadorca || (!revoked && targets.has(endpoint))
}

export function getActivePadorcaAgentId(): string | undefined {
  const active = getActiveWebEnvironmentOrNull('loaded')
  return isPadorca && !revoked && active ? agentForEnvironment(active) : undefined
}

export function agentForEnvironment(environment: StoredWebRuntimeEnvironment): string | undefined {
  const [entry] = environment.endpoints
  if (
    environment.endpoints.length !== 1 ||
    entry?.kind !== 'websocket' ||
    entry.id !== environment.preferredEndpointId
  ) {
    return undefined
  }
  const agentId = targets.get(entry.endpoint)
  return environment.runtimeId === null || environment.runtimeId === agentId ? agentId : undefined
}

export function isAllowedRuntimeEnvironment(environment: StoredWebRuntimeEnvironment): boolean {
  return !isPadorca || (!revoked && !!agentForEnvironment(environment))
}

export function accountStorageName(name: string): string {
  if (!isPadorca) {
    return name
  }
  if (!owner) {
    throw new Error('No authenticated Paddock account.')
  }
  return `padorca:${JSON.stringify([owner.userId, owner.projectId])}:${name}`
}

export function rememberHostChoice(choice: 'disconnected' | 'attempted'): void {
  if (isPadorca) {
    const active = getActivePadorcaAgentId()
    if (choice === 'disconnected' && active) {
      localStorage.removeItem(accountStorageName(`host:${active}`))
    }
    localStorage.setItem(accountStorageName('initialPairing'), choice)
  }
}

export function privateStorageName(name: string): string {
  if (!isPadorca) {
    return name
  }
  // A switch replaces the document. Late unload writes still belong to the old host.
  privateOwner ??= getActivePadorcaAgentId()
  if (!owner || !privateOwner) {
    throw new Error('No paired runtime environment.')
  }
  return `padorca:${JSON.stringify([owner.userId, owner.projectId, privateOwner])}:${name}`
}
