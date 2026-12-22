import { expect, onTestFinished, test, vi } from 'vitest'
import { decodePairingOffer } from '../../../shared/remote-runtime/pairing/pairing'
import { setup } from '../auth/session-lifetime.test-fixture'
import type { RuntimePairing } from './index'

test('only an explicit same-origin request for an authorized agent can mint a runtime offer', async () => {
  const { login, send, state, created, seedInitialHost } = await setup()
  await seedInitialHost()
  const { session } = await login()
  const path = '/api/pairing'
  const body = { agentId: 'agt_mine', userId: 'user_alice', projectId: 'prj_mine' }
  expect((await send(path, '', body)).status).toBe(401)
  expect((await send(path, session, body, 'https://foreign.test')).status).toBe(403)
  expect((await send(`${path}?agentId=agt_other`, session, body)).status).toBe(400)
  expect((await send(path, session, { ...body, userId: 'user_other' })).status).toBe(403)
  expect((await send(path, session, {})).status).toBe(400)
  expect((await send(path, session, { agentId: 'agt_mine' })).status).toBe(400)
  expect((await send(path, session, { ...body, agentId: 'agt_other' })).status).toBe(403)
  const response = await send(path, session, body)
  expect(response.status).toBe(200)
  expect(response.cacheControl).toBe('no-store')
  const result = JSON.parse(response.body)
  expect(result.agentId).toBe('agt_mine')
  const offer = decodePairingOffer(result.pairingUrl)
  expect(offer.v).toBe(2)
  expect(offer.scope).toBe('runtime')
  expect(offer.endpoint).toBe('wss://orca.example.test/api/runtime?agentId=agt_mine')
  expect(Object.keys(offer).sort()).toEqual([
    'deviceToken',
    'endpoint',
    'pairedDeviceId',
    'publicKeyB64',
    'scope',
    'v'
  ])
  expect(/^[a-f0-9]{48}$/.test(offer.deviceToken)).toBe(true)
  state.grant = false
  expect((await send(path, session, body)).status).toBe(403)
  expect(created).toHaveLength(0)
})

const initial = { initial: true, userId: 'user_alice', projectId: 'prj_mine' }

test('initial pairing creates one personal host across browsers, not one per grant or one per project', async () => {
  const { login, send, state, created, agent, restart } = await setup()
  agent.metadata.app = 'padorca'
  agent.metadata.name = 'Orca Server'
  const first = await login()
  const second = await login()
  const pair = async (session: string) => {
    const result = await send('/api/pairing', session, {
      initial: true,
      userId: state.userId,
      projectId: state.projectId
    })
    expect(result.status).toBe(200)
    const { agentId, pairingUrl } = JSON.parse(result.body)
    expect(agentId).toMatch(/^agt_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    const offer = decodePairingOffer(pairingUrl)
    expect(offer.endpoint).toBe(`wss://orca.example.test/api/runtime?agentId=${agentId}`)
    return { agentId, token: offer.deviceToken }
  }
  expect((await send('/api/account', first.session)).status).toBe(200)
  expect(created).toHaveLength(0)
  const [a, b] = await Promise.all([pair(first.session), pair(second.session)])
  expect(a.agentId).toBe(b.agentId)
  expect(a.token === b.token).toBe(false)
  expect(created).toHaveLength(1)
  expect(created[0]).toMatchObject({ author: { id: 'user_alice' }, body: { id: a.agentId } })
  await restart()
  state.grantId = 'grt_new'
  expect((await pair((await login()).session)).agentId).toBe(a.agentId)
  state.userId = 'user_bob'
  const bob = await pair((await login()).session)
  state.userId = 'user_alice'
  state.projectId = 'prj_other'
  const other = await pair((await login()).session)
  expect(new Set([a.agentId, bob.agentId, other.agentId]).size).toBe(3)
  expect(created).toHaveLength(3)
})

test('an ambiguous creation reuses its reserved ID and never recreates a missing confirmed host', async () => {
  const { login, send, state, created, agents, restart } = await setup()
  agents.length = 0
  const { session } = await login()
  const pair = () => send('/api/pairing', session, initial)
  state.failure = true
  expect((await pair()).status).toBe(502)
  const id = created[0].body.id
  await restart()
  state.failure = false
  state.loseResponse = true
  expect((await pair()).status).toBe(502)
  expect(created[1].body.id).toBe(id)
  await restart()
  state.loseResponse = false
  expect(JSON.parse((await pair()).body).agentId).toBe(id)
  agents[0].projectId = 'prj_other'
  expect((await pair()).status).toBe(403)
  agents.length = 0
  expect((await pair()).status).toBe(404)
  expect(created).toHaveLength(2)
})

test('only a matching account and a live grant can receive an initial offer', async () => {
  const { login, send, state, created, db } = await setup()
  const { session } = await login()
  const pair = (body: object) => send('/api/pairing', session, body)
  expect((await pair({ ...initial, userId: 'user_bob' })).status).toBe(403)
  expect((await pair({ ...initial, projectId: 'prj_other' })).status).toBe(403)
  expect((await pair({ ...initial, agentId: 'agt_mine' })).status).toBe(400)
  expect((await pair({ initial: true })).status).toBe(400)
  expect(created).toHaveLength(0)
  state.revokeOnCreate = true
  expect((await pair(initial)).status).toBe(403)
  expect(db.prepare('SELECT 1 FROM padorca_pairing_devices').get()).toBeUndefined()
  expect((await pair(initial)).status).toBe(401)
  state.grant = true
  state.grantId = 'grt_new'
  const next = await send('/api/pairing', (await login()).session, initial)
  expect(JSON.parse(next.body).agentId).toBe(created[0].body.id)
  expect(created).toHaveLength(1)
})

test('automatic provisioning never claims SSH or substitutes a non-default provider', async () => {
  const { login, send, state, created } = await setup()
  const { session } = await login()
  const pair = () => send('/api/pairing', session, initial)
  const [provider] = state.providers
  state.providers = [
    { ...provider, kind: 'ssh' },
    { ...provider, id: 'sbp_project', scope: 'project' },
    { ...provider, id: 'alternative', default: false }
  ]
  expect((await pair()).status).toBe(409)
  expect(created).toHaveLength(0)
  state.providers.push({ ...provider, id: 'default-local', kind: 'local' })
  expect((await pair()).status).toBe(200)
  expect(created[0].body.sandboxProvider).toBe('default-local')
})

test('a bearer authenticates only its own grant, user and host; first use ends offer expiry', async () => {
  const opened: RuntimePairing[] = []
  const { login, send, upgrade, state, seedInitialHost } = await setup(
    (_socket, _context, pairing) => {
      opened.push(pairing)
    }
  )
  await seedInitialHost()
  const { session } = await login()
  const owner = { userId: 'user_alice', projectId: 'prj_mine' }
  const created = await send('/api/agents', session, {
    ...owner,
    requestId: crypto.randomUUID(),
    name: 'Second'
  })
  const secondId = JSON.parse(created.body).id
  const agent = 'agt_mine'
  async function issue(cookie = session, agentId = agent) {
    const response = await send('/api/pairing', cookie, { ...owner, agentId })
    expect(response.status).toBe(200)
    return decodePairingOffer(JSON.parse(response.body).pairingUrl)
  }
  async function open(cookie = session, agentId = agent) {
    const socket = await upgrade(cookie, `${agentId}&orca-client=web`)
    if (typeof socket === 'number') {
      throw new Error(`Upgrade refused with ${socket}`)
    }
    onTestFinished(() => socket.terminate())
    return opened.shift()!
  }

  const active = await issue()
  const pending = await issue()
  const second = await issue(session, secondId)
  expect(pending.publicKeyB64 === active.publicKeyB64).toBe(true)
  expect(second.publicKeyB64 === active.publicKeyB64).toBe(false)
  expect(pending.deviceToken === active.deviceToken).toBe(false)
  const accept = (pairing: RuntimePairing) => pairing.resolveAuthenticatedDevice(active.deviceToken)
  expect(accept(await open(session, secondId)) === null).toBe(true)
  state.userId = 'user_bob'
  const bob = (await login()).session
  expect(
    (await send('/api/pairing', bob, { ...owner, userId: state.userId, agentId: agent })).status
  ).toBe(403)
  expect(await upgrade(bob, agent)).toBe(403)
  state.userId = 'user_alice'
  state.grantId = 'grt_second'
  const alternate = (await login()).session
  await issue(alternate)
  expect(accept(await open(alternate)) === null).toBe(true)
  state.grantId = 'grt_mine'

  const channel = await open()
  expect(() => channel.assertPaired()).toThrow()
  const device = accept(channel)
  expect(device?.deviceToken === active.deviceToken).toBe(true)
  expect(device?.deviceId === active.pairedDeviceId).toBe(true)
  expect(accept(channel) === null).toBe(true)
  channel.assertPaired()
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
  try {
    expect((await open()).resolveAuthenticatedDevice(pending.deviceToken) === null).toBe(true)
    expect(accept(await open())?.deviceToken === active.deviceToken).toBe(true)
    channel.assertPaired()
    state.grantId = 'grt_second'
    expect((await send('/api/account', session)).status).toBe(403)
    expect(() => channel.assertPaired()).toThrow()
  } finally {
    now.mockRestore()
  }
})
