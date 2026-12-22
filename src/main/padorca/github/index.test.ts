import { expect, test, vi } from 'vitest'
import { readGitHubConfig } from './config'
import { setup } from './github.test-fixture'

test('no dedicated app means no sign-in and no token storage', async () => {
  const { db, send } = setup(false)
  expect(await send('status')).toEqual({ state: 'unconfigured' })
  await expect(send('connect')).rejects.toMatchObject({ code: 'github_unconfigured' })
  expect(
    db.prepare("SELECT name FROM sqlite_schema WHERE name='padorca_github'").get()
  ).toBeUndefined()
  expect(() => readGitHubConfig({ PADORCA_GITHUB_CLIENT_SECRET: 'not-for-logs' })).toThrow(
    'Incomplete Padorca GitHub App configuration.'
  )
})

test('OAuth state and PKCE bind a single callback to the original session, grant and owned host', async () => {
  const { start, github, user, signal, state, send } = setup()
  const query = await start()
  for (const actor of [
    { ...user, id: 'another-session' },
    { ...user, grantKey: 'another-grant' }
  ]) {
    await expect(github.callback(actor, query, signal)).rejects.toMatchObject({ status: 400 })
  }
  const forged = new URLSearchParams(query)
  forged.append('installation_id', '31')
  await expect(github.callback(user, forged, signal)).rejects.toMatchObject({ status: 400 })
  expect(await github.callback(user, query, signal)).toBe('/#github-connected')
  await expect(github.callback(user, query, signal)).rejects.toMatchObject({ status: 400 })
  await expect(send('connect')).rejects.toMatchObject({ status: 409 })
  await expect(send('status', {}, { ...user, userId: 'bob' })).rejects.toMatchObject({
    status: 403
  })
  await expect(
    send('select', { agentId: 'agt_other', repositoryId: 42, write: true })
  ).rejects.toMatchObject({ status: 403 })
  expect(state.secret).toBeNull()
})

test('only a verified personal installation and owned repository qualify; organization, foreign and read-only grants cannot mint a write token', async () => {
  const { state, login, select, send } = setup()
  await login()
  state.org = true
  await expect(select()).rejects.toMatchObject({ status: 403 })
  state.org = false
  state.foreign = true
  await expect(select()).rejects.toMatchObject({ status: 403 })
  state.foreign = false
  state.push = false
  await expect(select()).rejects.toMatchObject({ status: 403 })
  await expect(send('select', { repositoryId: 55, write: false })).rejects.toMatchObject({
    status: 403
  })
  expect(state.installed).toBe(0)
  expect(await select(false)).toMatchObject({ selected: { name: 'person/repo', write: false } })
})

test('single-repo Basic access stays outside the guest; downgrade replaces the lease, then loss removes it', async () => {
  const { login, select, state, send, db } = setup()
  await login()
  const result = await select()
  expect(result).toMatchObject({ selected: { id: 42, name: 'person/repo', write: true } })
  expect(JSON.stringify(result)).not.toContain('private-')
  const sealed = db.prepare('SELECT hex(sealed) AS value FROM padorca_github').get()
  expect(Buffer.from(String(sealed?.value), 'hex').toString()).not.toContain('private-')
  expect(state.secret).toEqual({
    value: 'private-install-1',
    hosts: [{ host: 'github.com', auth: 'basic', username: 'x-access-token' }]
  })
  state.push = false
  expect(await send('status')).toMatchObject({ selected: { write: false } })
  expect(state.revoked.has('private-install-1')).toBe(true)
  state.push = true
  expect(await send('status')).toMatchObject({ selected: { write: false } })
  state.pull = false
  expect(await send('status')).toMatchObject({ selected: null })
  expect(state.revoked.has('private-install-2')).toBe(true)
  expect(state.secret).toBeNull()
})

test('installation scope and ownership are checked again after signing, before host injection', async () => {
  const { login, select, state } = setup()
  await login()
  state.scope = 666
  await expect(select()).rejects.toMatchObject({ status: 502 })
  state.scope = 42
  state.loseOnMint = true
  await expect(select()).rejects.toMatchObject({ status: 403 })
  expect(state.revoked).toEqual(new Set(['private-install-1', 'private-install-2']))
  expect(state.secret).toBeNull()
})

test('both the current and next provider must use external injection; moving away revokes access', async () => {
  const { state, send, login, select } = setup()
  state.kind = 'ssh'
  expect(await send('status')).toEqual({ state: 'unsupported' })
  await expect(send('connect')).rejects.toMatchObject({ status: 409 })
  state.kind = 'e2b'
  await login()
  await select()
  state.next = 'somewhere-else'
  expect(await send('status')).toEqual({ state: 'unsupported' })
  expect(state.secret).toBeNull()
  expect(state.revoked).toEqual(new Set(['private-install-1', 'private-access']))
})

test('a rate limit leaves access intact; concurrent checks rotate both tokens once and invalid refresh clears the host', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { state, login, select, send } = setup()
  await login()
  await select()
  state.limit = true
  await expect(send('status')).rejects.toMatchObject({ status: 502 })
  expect(state.revoked.size).toBe(0)
  state.limit = false
  vi.setSystemTime(Date.now() + 56 * 60_000)
  await Promise.all([send('status'), send('status')])
  expect(state.access).toBe('private-access-new')
  expect(state.installed).toBe(2)
  state.refreshDenied = true
  vi.setSystemTime(Date.now() + 56 * 60_000)
  expect(await send('status')).toEqual({ state: 'reconnect' })
  expect(state.secret).toBeNull()
  expect(state.revoked.has('private-install-2')).toBe(true)
})

test('disconnect after expiry removes the secret even without a usable user token', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { login, select, send, state } = setup()
  await login()
  await select()
  vi.setSystemTime(Date.now() + 8 * 3600_000)
  state.rejectUser = true
  state.refreshDenied = true
  expect(await send('disconnect')).toEqual({ state: 'disconnected' })
  expect(state.secret).toBeNull()
  expect(await send('status')).toEqual({ state: 'disconnected' })
})

test('deleting a host during issuance erases credentials and prevents a late write', async () => {
  const { login, select, state, user, agentId, db, github } = setup()
  await login()
  state.beforeMint = async () => github.forgetAgent(user, agentId)
  await expect(select()).rejects.toThrow()
  expect(state.secret).toBeNull()
  expect(db.prepare('SELECT * FROM padorca_github').get()).toBeUndefined()
  expect(state.revoked).toEqual(new Set(['private-access', 'private-install-1']))
})

test('only a live lease schedules renewal; transient failure backs off and the last socket cancels it', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const { login, select, state, user, agentId, github } = setup()
  const socket = new AbortController()
  github.watch(user, agentId, socket.signal)
  await login()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(vi.getTimerCount()).toBe(0)
  await select()
  await vi.advanceTimersByTimeAsync(49 * 60_000)
  expect(state.userCalls).toBe(2)
  state.limit = true
  await vi.advanceTimersByTimeAsync(90_000)
  state.limit = false
  await vi.advanceTimersByTimeAsync(59_000)
  expect(state.installed).toBe(1)
  await vi.advanceTimersByTimeAsync(1_000)
  await vi.waitFor(() => expect(state.secret).toMatchObject({ value: 'private-install-2' }))
  socket.abort()
  expect(vi.getTimerCount()).toBe(0)
})

test('socket fan-out shares one refresh; disconnect wins over queued checks and prevents reissue', async () => {
  const { login, select, state, user, agentId, github, send } = setup()
  await login()
  await select()
  const clients = Array.from({ length: 32 }, () => new AbortController())
  for (const client of clients) {
    github.watch(user, agentId, client.signal)
  }
  await new Promise((resolve) => setImmediate(resolve))
  await send('disconnect')
  clients.forEach((client) => client.abort())
  expect(state.userCalls).toBe(3)
  expect(state.installed).toBe(1)
  expect(state.secret).toBeNull()
  expect(state.revoked).toEqual(new Set(['private-install-1', 'private-access']))
})
