// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from 'vitest'
import {
  readStoredWebRuntimeEnvironment,
  saveStoredWebRuntimeEnvironment
} from '../pairing/web-runtime-environment'
import { createRuntimeEnvironmentsApi } from '../preload-api/runtime/web-runtime-environments-api'
import {
  manuallyDisconnectedEnvironmentIds,
  webRuntimeState
} from '../runtime/client/web-runtime-session'
import { beginLogin, openConnection, takeConnectionIntent } from './initial-connection'
import { privateStorageName, rememberHostChoice } from './session'
import { storeSelection } from './host-selection'
import { parseWebPairingInput } from '../pairing/web-pairing'

vi.mock('./mode', () => ({ isPadorca: true }))

const signal = new AbortController().signal
const owner = { userId: 'user', projectId: 'project' }
const empty = { ...owner, agents: [] }
const account = { ...owner, agents: [{ id: 'agt_other' }, { id: 'agt_mine' }] }
const endpoint = `ws://${location.host}/api/runtime?agentId=agt_mine`
const storageKey = 'padorca:["user","project"]:orca.web.runtimeEnvironment.v1'

function link(url = endpoint) {
  const code = btoa(
    JSON.stringify({
      v: 2,
      scope: 'runtime',
      endpoint: url,
      publicKeyB64: btoa('k'.repeat(32)),
      deviceToken: 'device'
    })
  )
  return `orca://pair?code=${encodeURIComponent(code)}`
}

const pairing = { agentId: 'agt_mine', pairingUrl: link() }

function respond(...responses: unknown[]) {
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/pairing') {
      const { initial, agentId, projectId, userId, ...extra } = JSON.parse(String(init.body))
      if (
        (initial !== true && agentId !== 'agt_mine') ||
        userId !== 'user' ||
        projectId !== 'project' ||
        Object.keys(extra).length
      ) {
        return new Response(null, { status: 400 })
      }
    }
    const response = responses.shift()
    return response instanceof Response ? response : Response.json(response)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
  webRuntimeState.activeEnvironment = null
  manuallyDisconnectedEnvironmentIds.clear()
})

it('consumes a normal login exactly once and never treats a reload as login', () => {
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'navigate' }] })
  beginLogin(false)
  expect(takeConnectionIntent()).toBe('login')
  expect(takeConnectionIntent()).toBe('restore')
  beginLogin(false)
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] })
  expect(takeConnectionIntent()).toBe('restore')
})

it('saves the newly authorized host, not the first agent, and reuses the pairing across tabs', async () => {
  respond(empty, pairing, account)
  expect(await openConnection('login', signal)).toBe('ready')
  const saved = readStoredWebRuntimeEnvironment()
  expect(saved?.endpoints[0]?.endpoint).toBe(endpoint)
  respond(empty, account, pairing, account)
  expect(await openConnection('login', signal)).toBe('ready')
  expect(readStoredWebRuntimeEnvironment()?.id).toEqual(saved?.id)
})

it.each([
  [pairing, empty],
  [{ ...pairing, agentId: 'agt_other' }, account],
  [
    { ...pairing, pairingUrl: link('wss://elsewhere.invalid/api/runtime?agentId=agt_mine') },
    account
  ]
])('does not persist an unlisted or mismatched target', async (response, refresh) => {
  respond(empty, response, refresh)
  expect(await openConnection('login', signal)).toBe('failed')
  expect(localStorage.getItem(storageKey)).toBeNull()
})

it('requires an explicit retry after a failed attempt, even on a new login', async () => {
  respond(empty, new Response(null, { status: 503 }), empty, empty, empty, pairing, account)
  expect(await openConnection('login', signal)).toBe('failed')
  expect(await openConnection('restore', signal)).toBe('disconnected')
  expect(await openConnection('login', signal)).toBe('disconnected')
  expect(await openConnection('connect', signal)).toBe('ready')
})

it('does not overwrite an inaccessible or conflicting saved pairing', async () => {
  respond(empty, pairing, account, account, empty, empty)
  expect(await openConnection('login', signal)).toBe('ready')
  const original = localStorage.getItem(storageKey)
  expect(
    await openConnection({ link: link(endpoint.replace('agt_mine', 'agt_other')) }, signal)
  ).toBe('keep-saved')
  expect(await openConnection('login', signal)).toBe('unavailable')
  expect(localStorage.getItem(storageKey)).toBe(original)
})

it('does not turn an invalid link into automatic host creation', async () => {
  respond(account, pairing, account)
  expect(await openConnection({ link: 'invalid' }, signal)).toBe('invalid-link')
  expect(localStorage.getItem(storageKey)).toBeNull()
})

it('keeps disconnect and removal across reload and login until explicit reconnection', async () => {
  respond(empty, pairing, account, account, account, account, account, account, pairing, account)
  expect(await openConnection('login', signal)).toBe('ready')
  const api = createRuntimeEnvironmentsApi()
  const original = readStoredWebRuntimeEnvironment()
  await api.disconnect({ selector: 'active' })
  manuallyDisconnectedEnvironmentIds.clear()
  webRuntimeState.activeEnvironment = null
  expect(await openConnection('restore', signal)).toBe('disconnected')
  expect(await openConnection('login', signal)).toBe('disconnected')
  expect(await openConnection('connect', signal)).toBe('ready')
  expect(readStoredWebRuntimeEnvironment()).toEqual(original)
  await api.remove({ selector: 'active' })
  expect(await openConnection('login', signal)).toBe('disconnected')
  expect(await openConnection('connect', signal)).toBe('ready')
  expect(readStoredWebRuntimeEnvironment()?.id).not.toBe(original?.id)
})

it('does not apply a late response after another tab has explicitly disconnected', async () => {
  const late = Response.json(pairing)
  late.json = async () => {
    rememberHostChoice('disconnected')
    return pairing
  }
  respond(empty, late, account)
  expect(await openConnection('login', signal)).toBe('disconnected')
  expect(localStorage.getItem(storageKey)).toBeNull()
})

it('rejects a changed account before saving the new offer under either owner', async () => {
  vi.resetModules()
  const session = await import('./initial-connection')
  respond(empty, pairing, { ...account, userId: 'other' })
  expect(await session.openConnection('login', signal)).toBe('signed-out')
  expect(localStorage.getItem(storageKey)).toBeNull()
  expect(
    localStorage.getItem('padorca:["other","project"]:orca.web.runtimeEnvironment.v1')
  ).toBeNull()
})

it('switches without changing the old document’s private storage or letting it overwrite the new pairing', async () => {
  respond(empty, pairing, account)
  expect(await openConnection('login', signal)).toBe('ready')
  const active = readStoredWebRuntimeEnvironment()!
  webRuntimeState.activeEnvironment = active
  const key = privateStorageName('drafts')
  const offer = parseWebPairingInput(link(endpoint.replace('agt_mine', 'agt_other')))!
  storeSelection(offer)
  saveStoredWebRuntimeEnvironment({ ...active, updatedAt: 1_800_000_000_000 })
  expect(privateStorageName('drafts')).toBe(key)
  expect(readStoredWebRuntimeEnvironment()?.endpoints[0].endpoint).toBe(offer.endpoint)
  storeSelection(parseWebPairingInput(link())!)
  expect(readStoredWebRuntimeEnvironment()?.id).toBe(active.id)
})

it('never provisions after the server records the last host deletion', async () => {
  respond({ ...empty, initial: false })
  expect(await openConnection('login', signal)).toBe('disconnected')
  expect(localStorage.getItem(storageKey)).toBeNull()
})
