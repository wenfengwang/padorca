import type { WebPairingOffer } from '../pairing/web-pairing'
import {
  clearStoredWebRuntimeEnvironment,
  createStoredWebRuntimeEnvironment,
  readStoredWebRuntimeEnvironment,
  saveStoredWebRuntimeEnvironment,
  type StoredWebRuntimeEnvironment
} from '../pairing/web-runtime-environment'
import {
  closeActiveRuntimeClients,
  manuallyDisconnectedEnvironmentIds,
  webRuntimeState
} from '../runtime/client/web-runtime-session'
import {
  accountStorageName,
  agentForEnvironment,
  getPadorcaAccount,
  rememberHostChoice,
  runtimeEndpoint
} from './session'

const pinKey = (id: string) => accountStorageName(`host:${id}`)

// Keep the workspace's web-* identity across switches, never an inactive device token.
function pin(id: string, environment: StoredWebRuntimeEnvironment) {
  localStorage.setItem(
    pinKey(id),
    JSON.stringify({
      id: environment.id,
      publicKey: environment.endpoints[0]?.publicKeyB64,
      revision: environment.pairingRevision ?? environment.createdAt
    })
  )
}

export function storeSelection(offer: WebPairingOffer): void {
  const host = getPadorcaAccount().agents.find(({ id }) => runtimeEndpoint(id) === offer.endpoint)
  if (!host || host.state === 'lost') {
    throw new Error('Server unavailable.')
  }
  const previous = readStoredWebRuntimeEnvironment()
  const previousId = previous && agentForEnvironment(previous)
  if (previous && previousId) {
    pin(previousId, previous)
  }
  const environment = createStoredWebRuntimeEnvironment({ name: host.name || 'Orca Server', offer })
  const saved = JSON.parse(localStorage.getItem(pinKey(host.id)) ?? 'null')
  if (
    saved &&
    typeof saved.id === 'string' &&
    /^web-[\w-]+$/.test(saved.id) &&
    saved.publicKey === offer.publicKeyB64 &&
    Number.isSafeInteger(saved.revision)
  ) {
    environment.id = saved.id
    environment.pairingRevision = Math.max(Date.now(), saved.revision + 1)
    environment.preferredEndpointId = `ws-${saved.id}`
    environment.endpoints[0].id = environment.preferredEndpointId
  }
  pin(host.id, environment)
  saveStoredWebRuntimeEnvironment(environment, true)
  localStorage.setItem(accountStorageName('initialPairing'), host.id)
}

export function selectionStamp(): string {
  const stored = readStoredWebRuntimeEnvironment()
  return JSON.stringify([
    localStorage.getItem(accountStorageName('initialPairing')),
    stored?.id,
    stored?.pairingRevision
  ])
}

export function isCurrentSelection(): boolean {
  const active = webRuntimeState.activeEnvironment
  const saved = readStoredWebRuntimeEnvironment()
  const choice = localStorage.getItem(accountStorageName('initialPairing'))
  return (
    !active ||
    (active.id === saved?.id &&
      active.pairingRevision === saved.pairingRevision &&
      choice !== 'disconnected' &&
      (!choice?.startsWith('agt_') || choice === agentForEnvironment(active)))
  )
}

export function leaveHost(): void {
  const active = webRuntimeState.activeEnvironment
  if (active) {
    manuallyDisconnectedEnvironmentIds.add(active.id)
  }
  closeActiveRuntimeClients()
  location.reload()
}

export function forgetSelection(id: string): void {
  localStorage.removeItem(pinKey(id))
  const active = webRuntimeState.activeEnvironment
  const saved = readStoredWebRuntimeEnvironment()
  if (
    saved?.endpoints[0]?.endpoint === runtimeEndpoint(id) ||
    localStorage.getItem(accountStorageName('initialPairing')) === id
  ) {
    rememberHostChoice('disconnected')
    clearStoredWebRuntimeEnvironment()
  }
  if (active?.endpoints[0]?.endpoint === runtimeEndpoint(id)) {
    leaveHost()
  }
}
