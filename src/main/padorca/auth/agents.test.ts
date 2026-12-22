import { once } from 'node:events'
import { expect, test } from 'vitest'
import { setup } from './session-lifetime.test-fixture'

const owner = { userId: 'user_alice', projectId: 'prj_mine' }
const target = { ...owner, agentId: 'agt_mine' }

test('project members cannot claim a personal host through metadata, old offers, or mutations', async () => {
  const { login, send, state, agents, db, upgrade, seedInitialHost } = await setup()
  await seedInitialHost()
  const alice = await login()
  expect((await send('/api/pairing', alice.session, target)).status).toBe(200)
  state.userId = 'user_bob'
  const bob = await login()
  const forged = { ...target, userId: state.userId }
  expect(JSON.parse((await send('/api/account', bob.session)).body).agents).toEqual([])
  expect((await send('/api/pairing', bob.session, forged)).status).toBe(403)
  expect((await send('/api/agents/rename', bob.session, { ...forged, name: 'Mine' })).status).toBe(
    403
  )
  for (const action of ['delete', 'rebuild']) {
    expect(
      (await send(`/api/agents/${action}`, bob.session, { ...forged, confirm: true })).status
    ).toBe(403)
  }
  const key = db.prepare('SELECT grant_key FROM padorca_pairing_devices').get()
  db.prepare('UPDATE padorca_pairing_devices SET grant_key=?').run(
    String(key?.grant_key).replace('user_alice', 'user_bob')
  )
  expect(await upgrade(bob.session, target.agentId)).toBe(403)
  expect(agents[0].id).toBe(target.agentId)
})

test('manual creation is idempotent per owner and request, even after a lost response', async () => {
  const { login, send, state, created, restart } = await setup()
  const { session } = await login()
  const body = { ...owner, requestId: crypto.randomUUID(), name: 'Server' }
  const create = () => send('/api/agents', session, body)
  state.loseResponse = true
  expect((await create()).status).toBe(502)
  await restart()
  state.loseResponse = false
  const [a, b] = await Promise.all([create(), create()])
  expect(a.status).toBe(200)
  expect(a.body).toBe(b.body)
  expect(created).toHaveLength(1)
  expect((await send('/api/agents', session, { ...body, userId: 'user_bob' })).status).toBe(403)
  expect(
    (await send('/api/agents', session, { ...body, requestId: crypto.randomUUID() })).status
  ).toBe(200)
  expect(created).toHaveLength(2)
  expect((await send('/api/pairing', session, { ...owner, initial: true })).status).toBe(403)
})

test('only a lost sandbox can be rebuilt and permanent deletion revokes devices without reprovisioning', async () => {
  const { login, send, created, agent, restart, upgrade, seedInitialHost } = await setup()
  await seedInitialHost()
  const { session } = await login()
  const confirm = { ...target, confirm: true }
  expect((await send('/api/agents/rebuild', session, confirm)).status).toBe(409)
  agent.sandbox.state = 'lost'
  expect((await send('/api/pairing', session, target)).status).toBe(403)
  expect((await send('/api/agents/rebuild', session, confirm)).status).toBe(200)
  expect(agent.sandbox.state).toBe('sleeping')
  expect((await send('/api/agents/rename', session, { ...target, name: 'Next' })).status).toBe(200)
  expect(agent.metadata.name).toBe('Next')
  expect((await send('/api/pairing', session, target)).status).toBe(200)
  const socket = await upgrade(session, target.agentId)
  if (typeof socket === 'number') {
    throw new Error('Expected live socket')
  }
  const closed = once(socket, 'close')
  expect((await send('/api/agents/delete', session, target)).status).toBe(400)
  expect((await send('/api/agents/delete', session, confirm)).status).toBe(200)
  expect((await closed)[0]).toBe(4403)
  await restart()
  expect(JSON.parse((await send('/api/account', session)).body)).toEqual({
    ...owner,
    agents: [],
    initial: false
  })
  expect((await send('/api/pairing', session, { ...owner, initial: true })).status).toBe(403)
  expect(created).toHaveLength(0)
})
