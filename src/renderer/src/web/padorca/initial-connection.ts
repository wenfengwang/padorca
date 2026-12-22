import type { PadorcaAccount } from '../../../../shared/padorca/account'
import { pairedRuntimeConnectionFromOffer } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import {
  clearPairingInputFromAddressBar,
  decideWebPairingStartup,
  readPairingInputFromLocation,
  type WebPairingOffer
} from '../pairing/web-pairing'
import {
  hasStoredWebRuntimeEnvironment,
  readStoredWebRuntimeEnvironment
} from '../pairing/web-runtime-environment'
import { WebRuntimeClient } from '../runtime/client/web-runtime-client'
import {
  manuallyDisconnectedEnvironmentIds,
  webRuntimeState
} from '../runtime/client/web-runtime-session'
import {
  accountStorageName,
  agentForEnvironment,
  authenticate,
  getPadorcaAccount,
  rememberHostChoice,
  runtimeEndpoint
} from './session'
import { finishGitHubRedirect } from './github'
import { isCurrentSelection, leaveHost, selectionStamp, storeSelection } from './host-selection'

const loginKey = 'padorca:login'

export type ConnectionIntent = 'login' | 'restore' | 'connect' | { link: string }
export type ConnectionResult =
  | 'signed-out'
  | 'ready'
  | 'disconnected'
  | 'unavailable'
  | 'invalid-link'
  | 'keep-saved'
  | 'failed'

export function beginLogin(fromLink: boolean): void {
  try {
    // Never persist the link's credentials across the OAuth redirect.
    sessionStorage.setItem(loginKey, fromLink ? 'link' : '1')
  } catch {
    // Without the intent, the user can still connect explicitly after login.
  }
}

export function takeConnectionIntent(): ConnectionIntent {
  let pending: string | null = null
  try {
    pending = sessionStorage.getItem(loginKey)
    sessionStorage.removeItem(loginKey)
  } catch {
    pending = null
  }
  if (finishGitHubRedirect()) {
    return 'restore'
  }
  if (location.search || location.hash) {
    const link = readPairingInputFromLocation(location) ?? ''
    clearPairingInputFromAddressBar()
    return { link }
  }
  const navigation = performance.getEntriesByType('navigation')[0]
  if (!navigation || !('type' in navigation) || navigation.type !== 'navigate') {
    return 'restore'
  }
  if (pending === 'link') {
    return { link: '' }
  }
  return pending === '1' ? 'login' : 'restore'
}

async function verifyLink(link: string, signal: AbortSignal) {
  const decision = decideWebPairingStartup({ initialPairingInput: link, storedEnvironment: null })
  if (decision.kind !== 'auto-save-runtime-offer') {
    return null
  }
  const { offer } = decision
  const client = new WebRuntimeClient(pairedRuntimeConnectionFromOffer(offer), { reconnect: false })
  try {
    const status = await client.call('status.get', undefined, { timeoutMs: 15_000, signal })
    return status.ok &&
      status._meta.runtimeId &&
      runtimeEndpoint(status._meta.runtimeId) === offer.endpoint
      ? offer
      : null
  } finally {
    client.close()
  }
}

async function requestHost(
  { userId, projectId }: Pick<PadorcaAccount, 'userId' | 'projectId'>,
  signal: AbortSignal,
  requested?: string
): Promise<WebPairingOffer | 'failed' | 'signed-out'> {
  const response = await fetch('/api/pairing', {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      requested ? { agentId: requested, userId, projectId } : { initial: true, userId, projectId }
    ),
    signal
  })
  if (response.status === 401 || (response.status === 403 && !(await authenticate(signal)))) {
    return 'signed-out'
  }
  if (!response.ok) {
    return 'failed'
  }
  const { agentId, pairingUrl } = await response.json()
  if (
    typeof agentId !== 'string' ||
    !agentId ||
    (requested && requested !== agentId) ||
    typeof pairingUrl !== 'string'
  ) {
    return 'failed'
  }
  if (!(await authenticate(signal))) {
    return 'signed-out'
  }
  const decision = decideWebPairingStartup({
    initialPairingInput: pairingUrl,
    storedEnvironment: null
  })
  return decision.kind === 'auto-save-runtime-offer' &&
    decision.offer.endpoint === runtimeEndpoint(agentId)
    ? decision.offer
    : 'failed'
}

export async function switchHost(id: string, signal: AbortSignal): Promise<void> {
  const stamp = selectionStamp()
  const switchTo = async () => {
    const account = getPadorcaAccount()
    if (!account.agents.some((item) => item.id === id && item.state !== 'lost')) {
      throw new Error('Server unavailable.')
    }
    const offer = await requestHost(account, signal, id)
    signal.throwIfAborted()
    if (typeof offer === 'string' || stamp !== selectionStamp() || !isCurrentSelection()) {
      throw new Error('Server changed.')
    }
    storeSelection(offer)
    leaveHost()
  }
  return navigator.locks
    ? navigator.locks.request(accountStorageName('initialPairing'), { signal }, switchTo)
    : switchTo()
}

export async function openConnection(
  intent: ConnectionIntent,
  signal: AbortSignal
): Promise<ConnectionResult> {
  const identity = await authenticate(signal)
  if (!identity) {
    return 'signed-out'
  }
  const key = accountStorageName('initialPairing')
  const connect = async (): Promise<ConnectionResult> => {
    signal.throwIfAborted()
    let stored = readStoredWebRuntimeEnvironment()
    if (!stored && hasStoredWebRuntimeEnvironment()) {
      // A tab ahead of us in the lock may have created a host after our account read.
      if (!(await authenticate(signal))) {
        return 'signed-out'
      }
      stored = readStoredWebRuntimeEnvironment()
      if (!stored) {
        return 'unavailable'
      }
    }
    if (!stored && webRuntimeState.activeEnvironment) {
      return 'unavailable'
    }
    const choice = localStorage.getItem(key)
    if (
      intent !== 'connect' &&
      (choice === 'disconnected' || manuallyDisconnectedEnvironmentIds.size)
    ) {
      return 'disconnected'
    }
    let target: string | undefined
    if (stored) {
      if (typeof intent === 'object') {
        const decision = decideWebPairingStartup({
          initialPairingInput: intent.link,
          storedEnvironment: stored
        })
        if (decision.kind !== 'auto-save-runtime-offer') {
          return 'keep-saved'
        }
      }
      if (intent === 'connect') {
        rememberHostChoice('attempted')
        manuallyDisconnectedEnvironmentIds.delete(stored.id)
      }
      if (intent !== 'login') {
        return 'ready'
      }
      target = agentForEnvironment(stored)
      if (!target) {
        return 'unavailable'
      }
    } else if (typeof intent !== 'object') {
      if (choice?.startsWith('agt_')) {
        target = choice
      } else if (
        intent === 'restore' ||
        (intent === 'login' && choice !== null) ||
        identity.initial === false
      ) {
        return 'disconnected'
      }
    }
    if (location.search || location.hash) {
      return 'invalid-link'
    }

    // Consume the attempt before any request: an interrupted POST may already have created a host.
    if (!target) {
      rememberHostChoice('attempted')
    }
    const stamp = selectionStamp()
    const offer =
      typeof intent === 'object'
        ? await verifyLink(intent.link, signal).catch(() => null)
        : await requestHost(identity, signal, target).catch(() => 'failed' as const)
    if (!offer) {
      return 'invalid-link'
    }
    if (typeof offer === 'string') {
      return offer
    }
    signal.throwIfAborted()
    if (selectionStamp() !== stamp || manuallyDisconnectedEnvironmentIds.size) {
      return 'disconnected'
    }
    if (
      (!stored && hasStoredWebRuntimeEnvironment()) ||
      webRuntimeState.activeEnvironment ||
      location.search ||
      location.hash
    ) {
      return 'unavailable'
    }
    storeSelection(offer)
    return 'ready'
  }
  return navigator.locks ? navigator.locks.request(key, { signal }, connect) : connect()
}
