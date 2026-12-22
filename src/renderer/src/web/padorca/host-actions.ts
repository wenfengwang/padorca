import type { PadorcaAccount, PadorcaHost } from '../../../../shared/padorca/account'
import { saveStoredWebRuntimeEnvironment } from '../pairing/web-runtime-environment'
import { webRuntimeState } from '../runtime/client/web-runtime-session'
import { forgetSelection, isCurrentSelection, leaveHost } from './host-selection'
import { switchHost } from './initial-connection'
import { authenticate, getActivePadorcaAgentId, getPadorcaAccount } from './session'

export type HostAction =
  | { kind: 'create'; requestId: string }
  | { kind: 'rename' | 'delete' | 'rebuild' | 'remove' | 'switch'; host: PadorcaHost }

export async function loadHosts(signal: AbortSignal): Promise<PadorcaAccount> {
  const account = await authenticate(signal)
  if (!account || !isCurrentSelection()) {
    leaveHost()
    throw new Error('Connection changed.')
  }
  return account
}

export async function runHostAction(action: HostAction, name: string, signal: AbortSignal) {
  if (action.kind === 'switch') {
    await switchHost(action.host.id, signal)
    return
  }
  if (action.kind === 'remove') {
    await loadHosts(signal)
    if (action.host.id === getActivePadorcaAgentId()) {
      forgetSelection(action.host.id)
    }
    return
  }
  const { userId, projectId } = getPadorcaAccount()
  const fields =
    action.kind === 'create'
      ? { name, requestId: action.requestId }
      : { agentId: action.host.id, ...(action.kind === 'rename' ? { name } : { confirm: true }) }
  const response = await fetch(
    action.kind === 'create' ? '/api/agents' : `/api/agents/${action.kind}`,
    {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, projectId, ...fields }),
      signal
    }
  )
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      await loadHosts(signal)
    }
    throw new Error('Server request failed.')
  }
  const { id } = await response.json()
  if (typeof id !== 'string' || (action.kind !== 'create' && id !== action.host.id)) {
    throw new Error('Unexpected server.')
  }
  if (action.kind === 'delete') {
    forgetSelection(id)
  }
  const account = await loadHosts(signal)
  if (action.kind === 'create' && !webRuntimeState.activeEnvironment) {
    await switchHost(id, signal)
  }
  const active = webRuntimeState.activeEnvironment
  if (action.kind === 'rename' && active && id === getActivePadorcaAgentId()) {
    active.name = name
    saveStoredWebRuntimeEnvironment(active)
  }
  return account
}
