import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isUint8Array } from 'node:util/types'
import { expect, test } from 'vitest'
import { openDatabase } from './database'
import { setup } from './session-lifetime.test-fixture'
import { webHeaders } from './web'

test('chat thumbnails may fetch blobs without allowing connections to another host', () => {
  const headers = webHeaders(new URL('https://orca.example.test:8443'))
  const policy = headers.get('Content-Security-Policy')?.split('; ')
  expect(policy?.filter((rule) => rule.startsWith('connect-src '))).toEqual([
    "connect-src 'self' blob: wss://orca.example.test:8443"
  ])
})

test('opening private state never creates or modifies files under the static root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'padorca-storage-'))
  try {
    const web = join(root, 'web')
    await mkdir(web)
    const page = join(web, 'web-index.html')
    await writeFile(page, 'untouched')
    const before = await stat(page)
    await expect(openDatabase(page, web)).rejects.toThrow('outside the web root')
    expect((await stat(page)).mode).toBe(before.mode)
    expect(await readFile(page, 'utf8')).toBe('untouched')
    await expect(openDatabase(join(web, 'data', 'private.db'), web)).rejects.toThrow(
      'outside the web root'
    )
    await expect(stat(join(web, 'data'))).rejects.toMatchObject({ code: 'ENOENT' })
    const database = join(root, 'private', 'account.db')
    const first = await openDatabase(database, web)
    first.close()
    const reopened = await openDatabase(database, web)
    reopened.close()
    if (process.platform !== 'win32') {
      expect((await stat(database)).mode & 0o777).toBe(0o600)
      const alias = join(root, 'alias')
      await symlink(web, alias)
      await expect(openDatabase(join(alias, 'db'), web)).rejects.toThrow('outside the web root')
      const link = join(root, 'private', 'alias.db')
      await symlink(page, link)
      await expect(openDatabase(link, web)).rejects.toThrow('private regular file')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('only a one-use browser-bound sign-in for this app enables project access', async () => {
  const { send, begin, login, state } = await setup()
  const { url } = await begin()
  expect((await send(url, (await begin()).key)).status).toBe(400)
  state.audience = 'another-client'
  expect((await login()).session).toBe('')
  state.audience = 'client'
  state.app = 'another'
  expect((await login()).status).toBe(403)
  state.app = 'padorca'
  state.grant = false
  const attempt = await begin()
  const pending = await send(attempt.url, attempt.key)
  expect(new URL(pending.location).searchParams.get('return_to')).toBe(
    'https://orca.example.test/auth/continue'
  )
  expect((await send(attempt.url, attempt.key)).session).toBe('')
  expect((await send('/api/account', pending.session)).status).toBe(403)
  state.grant = true
  const bound = await send('/auth/continue', pending.session)
  expect((await send('/api/account', pending.session)).status).toBe(401)
  expect(JSON.parse((await send('/api/account', bound.session)).body)).toEqual({
    userId: 'user_alice',
    projectId: 'prj_mine',
    agents: [],
    initial: true
  })
})

const preview = {
  origin: 'https://orca.paddockai.dev',
  hostBinding: JSON.stringify({
    userId: 'user_alice',
    projectId: 'prj_mine',
    grantId: 'grt_mine',
    agentId: 'agt_mine'
  })
}

test('only the exact current grant can pair the listed Padorca host after project authorization', async () => {
  const { send, login, state, agent, agents, created } = await setup(undefined, preview)
  const account = async (cookie: string) => JSON.parse((await send('/api/account', cookie)).body)
  const pair = (cookie: string) =>
    send('/api/pairing', cookie, { initial: true, userId: 'user_alice', projectId: 'prj_mine' })
  state.grant = false
  const pending = await login()
  expect((await pair(pending.session)).status).toBe(403)
  state.grant = true
  const { session } = await send('/auth/continue', pending.session)
  expect((await pair(session)).status).toBe(403)
  agent.metadata.app = 'padorca'
  agents.unshift({ ...agent, id: 'agt_second' })
  expect(await account(session)).toEqual({
    userId: 'user_alice',
    projectId: 'prj_mine',
    agents: [{ id: 'agt_mine', name: 'Mine', state: 'awake' }],
    initial: true
  })
  expect(JSON.parse((await pair(session)).body).agentId).toBe('agt_mine')
  state.grantId = 'grt_new'
  const replacement = await login()
  expect((await pair(replacement.session)).status).toBe(403)
  state.grantId = 'grt_mine'
  agent.metadata.app = 'another'
  expect((await pair(session)).status).toBe(403)
  expect(created).toHaveLength(0)
  state.userId = 'user_bob'
  const bob = await login()
  expect((await pair(bob.session)).status).toBe(403)
  const offer = await send('/api/pairing', bob.session, {
    initial: true,
    userId: 'user_bob',
    projectId: 'prj_mine'
  })
  expect(offer.status).toBe(200)
  expect(JSON.parse(offer.body).agentId).not.toBe('agt_mine')
  expect(created).toHaveLength(1)
})

test('a host binding is inert on other sites and cannot authorize manual pairing', async () => {
  const { send, login, agent } = await setup(undefined, { hostBinding: preview.hostBinding })
  agent.metadata.app = 'padorca'
  const { session } = await login()
  const body = { agentId: 'agt_mine', userId: 'user_alice', projectId: 'prj_mine' }
  expect((await send('/api/pairing', session, { ...body, initial: true })).status).toBe(400)
  const result = await send('/api/pairing', session, {
    initial: true,
    userId: 'user_alice',
    projectId: 'prj_mine'
  })
  expect(result.status).toBe(200)
  expect(JSON.parse(result.body).agentId).not.toBe('agt_mine')
  expect((await send('/api/pairing', session, body)).status).toBe(403)
})

test('concurrent reads share refresh rotation; a rejected refresh cannot recover the session', async () => {
  const { send, login, state } = await setup()
  const { session } = await login()
  const read = () => send('/api/account', session)
  state.access = 'rotated'
  expect((await Promise.all([read(), read()])).map((result) => result.status)).toEqual([200, 200])
  state.access = 'rotated-again'
  expect((await read()).status).toBe(200)
  state.refresh = 'revoked'
  state.access = 'expired'
  expect((await read()).status).toBe(401)
  state.access = 'rotated-again'
  expect((await read()).status).toBe(401)
})

test('only the signed-in author and selected provider reach the single bare-agent creation', async () => {
  const { send, login, created, state } = await setup()
  const { session } = await login()
  const body = {
    name: 'Mine',
    sandboxProvider: 'builtin',
    userId: 'user_alice',
    projectId: 'prj_mine',
    requestId: crypto.randomUUID()
  }
  expect((await send('/api/agents', session, body, 'https://foreign.test')).status).toBe(403)
  expect(
    (
      await send('/api/agents', session, {
        ...body,
        author: 'forged',
        projectId: 'prj_other',
        secrets: {}
      })
    ).status
  ).toBe(400)
  expect((await send('/api/agents', session, { ...body, sandboxProvider: 'unknown' })).status).toBe(
    409
  )
  expect((await send('/api/sandbox-providers', session)).body).not.toContain('hidden')
  state.failure = true
  const error = await send('/api/agents', session, body)
  expect(error.status).toBe(502)
  expect(error.body).not.toContain('private')
  expect(created).toEqual([
    {
      author: { id: 'user_alice', name: null },
      body: {
        id: expect.stringMatching(/^agt_/),
        sandboxProvider: 'builtin',
        metadata: { app: 'padorca', name: 'Mine' }
      }
    }
  ])
})

test('the runtime rejects foreign origins and projects; revocation and logout close active sockets', async () => {
  const { send, login, state, upgrade, seedInitialHost } = await setup()
  await seedInitialHost()
  const { session } = await login()
  expect(await upgrade(session, 'agt_mine', 'https://foreign.test')).toBe(403)
  expect(await upgrade('', 'agt_mine')).toBe(401)
  expect(await upgrade(session, 'agt_other')).toBe(403)
  expect(await upgrade(session, 'agt_mine&token=browser')).toBe(400)
  expect(await upgrade(session, 'agt_mine')).toBe(403)
  const issue = (cookie: string) =>
    send('/api/pairing', cookie, {
      agentId: 'agt_mine',
      userId: 'user_alice',
      projectId: 'prj_mine'
    })
  expect((await issue(session)).status).toBe(200)
  expect(await upgrade(session, 'agt_mine&orca-client=web&orca-client=web')).toBe(400)
  expect(await upgrade(session, 'agt_mine&agentId=agt_mine')).toBe(400)
  expect(await upgrade(session, 'agt_mine&orca-client=mobile')).toBe(400)
  const socket = await upgrade(session, 'agt_mine&orca-client=web')
  if (typeof socket === 'number') {
    throw new Error('Expected a live socket')
  }
  const closed = once(socket, 'close')
  state.projectId = 'prj_moved'
  expect((await send('/api/account', session)).status).toBe(403)
  expect((await closed)[0]).toBe(4403)
  state.projectId = 'prj_mine'
  expect((await send('/api/account', session)).status).toBe(401)
  const fresh = (await login()).session
  expect(await upgrade(fresh, 'agt_mine')).toBe(403)
  expect((await issue(fresh)).status).toBe(200)
  const next = await upgrade(fresh, 'agt_mine')
  if (typeof next === 'number') {
    throw new Error('Expected a live socket')
  }
  const ended = once(next, 'close')
  expect((await send('/auth/logout', fresh, {})).status).toBe(204)
  expect((await ended)[0]).toBe(4401)
  expect((await send('/api/account', fresh)).status).toBe(401)
})

test('opaque secure cookies and authenticated server-side storage never serve credentials as assets', async () => {
  const { send, login, db } = await setup()
  const { session, cookies } = await login()
  expect(cookies.join(';')).toMatch(
    /__Host-padorca_account=[\w-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure/
  )
  const sealed = db.prepare('SELECT sealed FROM padorca_auth').get()?.sealed
  if (!isUint8Array(sealed)) {
    throw new Error('Expected a sealed account blob')
  }
  expect(Buffer.from(sealed).toString()).not.toContain('private-')
  db.prepare('UPDATE padorca_auth SET expires = expires + 1000').run()
  expect((await send('/api/account', session)).status).toBe(401)
  expect((await send('/')).status).toBe(200)
  expect(await send('/assets/app.js')).toMatchObject({
    status: 200,
    type: expect.stringMatching(/^(?:text|application)\/javascript\b/),
    nosniff: 'nosniff'
  })
  expect(await send('/assets/style.css')).toMatchObject({
    status: 200,
    type: expect.stringMatching(/^text\/css\b/),
    nosniff: 'nosniff'
  })
  expect((await send('/assets/..%2f..%2fprivate.txt')).status).toBe(404)
})
