import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { onTestFinished } from 'vitest'
import { WebSocket } from 'ws'
import { createPadorcaServer } from '../server'
import { readConfig } from './config'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected loopback')
  }
  return `http://127.0.0.1:${address.port}`
}

export async function setup(
  serve: Parameters<typeof createPadorcaServer>[3] = () => {},
  {
    origin = 'https://orca.example.test',
    hostBinding
  }: { origin?: string; hostBinding?: string } = {}
) {
  const host = new URL(origin).host
  const db = new DatabaseSync(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'padorca-'))
  const web = join(root, 'web')
  await mkdir(join(web, 'assets'), { recursive: true })
  await writeFile(join(web, 'web-index.html'), '<!doctype html>')
  await writeFile(join(web, 'assets', 'app.js'), 'export const value = 1')
  await writeFile(join(web, 'assets', 'style.css'), 'body {}')
  await writeFile(join(root, 'private.txt'), 'private')
  onTestFinished(async () => {
    db.close()
    await rm(root, { recursive: true, force: true })
  })
  const keys = await generateKeyPair('RS256')
  const jwk = await exportJWK(keys.publicKey)
  const state = {
    grant: true,
    grantId: 'grt_mine',
    userId: 'user_alice',
    app: 'padorca',
    projectId: 'prj_mine',
    audience: 'client',
    challenge: '',
    access: 'private-access',
    refresh: 'private-refresh',
    failure: false,
    loseResponse: false,
    revokeOnCreate: false,
    providers: [
      {
        id: 'builtin',
        kind: 'e2b',
        name: 'Built-in',
        scope: 'deployment',
        default: true,
        config: { private: 'hidden' }
      }
    ]
  }
  const created: { author: unknown; body: { id?: string; sandboxProvider: string } }[] = []
  const agent = {
    id: 'agt_mine',
    projectId: 'prj_mine',
    sandboxProvider: 'builtin',
    sandbox: { provider: 'builtin', scope: 'deployment', state: 'awake' },
    metadata: { name: 'Mine', app: 'another', private: 'hidden' }
  }
  const other = { ...agent, id: 'agt_other', projectId: 'prj_other', metadata: { app: 'padorca' } }
  const agents = [agent, other]
  const upstream: string = await listen(
    createServer(async (req, res) => {
      const url = new URL(req.url!, upstream)
      function json(data: unknown, status = 200) {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
      }
      if (url.pathname === '/.well-known/jwks.json') {
        return json({ keys: [jwk] })
      }
      if (url.pathname === '/oauth/token') {
        const form = new URLSearchParams(await text(req))
        if (
          req.headers.authorization !== `Basic ${Buffer.from('client:secret').toString('base64')}`
        ) {
          return json({}, 401)
        }
        if (form.get('grant_type') === 'refresh_token') {
          if (form.get('refresh_token') !== state.refresh) {
            return json({ error: 'invalid_grant' }, 400)
          }
          state.refresh += '-rotated'
          return json({
            access_token: state.access,
            refresh_token: state.refresh,
            expires_in: 3600
          })
        }
        const hash = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url')
        if (hash !== state.challenge) {
          return json({}, 401)
        }
        const token = await new SignJWT({ sub: state.userId })
          .setProtectedHeader({ alg: 'RS256' })
          .setAudience(state.audience)
          .setIssuer(upstream)
          .setExpirationTime('5m')
          .sign(keys.privateKey)
        return json({
          id_token: token,
          access_token: 'private-access',
          refresh_token: 'private-refresh',
          expires_in: 3600
        })
      }
      if (req.headers.authorization !== `Bearer ${state.access}`) {
        return json({}, 401)
      }
      if (url.pathname === '/cloud/v1/apps/grant') {
        if (state.grant) {
          return json({ app: state.app, id: state.grantId, projectId: state.projectId })
        }
        const grantUrl = `${upstream}/apps/padorca/authorize${url.search}`
        return json({ error: { details: { reason: 'grant_required', grantUrl } } }, 404)
      }
      const target = agents.find(
        (item) =>
          url.pathname === `/v1/agents/${item.id}` ||
          url.pathname === `/v1/agents/${item.id}/sandbox/recreate`
      )
      if (target) {
        if (req.method === 'DELETE') {
          agents.splice(agents.indexOf(target), 1)
          return res.writeHead(204).end()
        }
        if (req.method === 'PATCH') {
          Object.assign(target.metadata, JSON.parse(await text(req)).metadata)
        }
        if (req.method === 'POST' && url.pathname.endsWith('/sandbox/recreate')) {
          target.sandbox.state = 'sleeping'
          return res.writeHead(204).end()
        }
        return json(target)
      }
      if (url.pathname === `/v1/projects/${state.projectId}/sandbox-providers`) {
        return json({ data: state.providers, nextCursor: null })
      }
      if (url.pathname === `/v1/projects/${state.projectId}/agents`) {
        if (req.method === 'GET') {
          return json({ data: agents, nextCursor: null })
        }
        const body = JSON.parse(await text(req))
        created.push({ author: JSON.parse(String(req.headers['paddock-author'] ?? 'null')), body })
        if (state.failure) {
          return json({ error: { code: 'unavailable', retryable: true, message: 'private' } }, 503)
        }
        if (!body.id) {
          return json(agent)
        }
        if (
          req.headers['idempotency-key'] !== body.id ||
          agents.some((item) => item.id === body.id)
        ) {
          return json({}, 409)
        }
        const host = {
          ...body,
          projectId: state.projectId,
          sandbox: { provider: body.sandboxProvider, scope: 'deployment', state: 'sleeping' }
        }
        agents.push(host)
        if (state.revokeOnCreate) {
          state.grant = false
        }
        if (state.loseResponse) {
          return res.destroy()
        }
        return json(host, 201)
      }
      return json({}, 404)
    })
  )
  const config = readConfig({
    PADORCA_PUBLIC_URL: origin,
    PADORCA_HOST_BINDING: hostBinding,
    PADORCA_CLERK_OAUTH_ISSUER: upstream,
    PADORCA_CLERK_OAUTH_CLIENT_ID: 'client',
    PADORCA_CLERK_OAUTH_CLIENT_SECRET: 'secret',
    PADORCA_KEY_SECRET: randomBytes(32).toString('hex'),
    PADORCA_CLOUD_API_URL: `${upstream}/cloud/v1`,
    PADORCA_PADDOCK_BASE_URL: upstream,
    PADORCA_CONSOLE_URL: upstream
  })
  let server = createPadorcaServer(config, db, web, serve)
  let base = await listen(server)
  async function restart() {
    server.close()
    server.closeAllConnections()
    server = createPadorcaServer(config, db, web, serve)
    base = await listen(server)
  }
  async function send(path: string, cookie = '', body?: object, source = origin) {
    const req = request(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { host, cookie, origin: source, 'content-type': 'application/json' }
    })
    const response = once(req, 'response')
    req.end(body ? JSON.stringify(body) : undefined)
    const [res] = await response
    const cookies: string[] = res.headers['set-cookie'] ?? []
    const session = cookies.find((item) => !item.includes('Max-Age=0;'))?.split(';')[0] ?? ''
    return {
      status: res.statusCode,
      type: res.headers['content-type'],
      cacheControl: res.headers['cache-control'],
      nosniff: res.headers['x-content-type-options'],
      location: res.headers.location,
      session,
      cookies,
      body: await text(res)
    }
  }
  async function begin() {
    const start = await send('/auth/login')
    const query = new URL(start.location).searchParams
    state.challenge = query.get('code_challenge')!
    return { url: `/auth/callback?state=${query.get('state')}&code=ok`, key: start.session }
  }
  async function login() {
    const { url, key } = await begin()
    return send(url, key)
  }
  function upgrade(cookie: string, id: string, source = origin) {
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/runtime?agentId=${id}`, {
      origin: source,
      headers: { host, cookie }
    })
    return new Promise<WebSocket | number>((resolve, reject) => {
      socket.on('error', reject)
      socket.once('open', () => resolve(socket))
      socket.once('unexpected-response', (_, res) => {
        res.resume()
        resolve(res.statusCode!)
      })
    })
  }
  async function seedInitialHost() {
    agent.metadata.app = 'padorca'
    db.exec(`CREATE TABLE padorca_initial_hosts (
      owner TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0
    ) STRICT`)
    const owner = JSON.stringify([config.issuer, 'user_alice', 'prj_mine'])
    db.prepare('INSERT INTO padorca_initial_hosts VALUES (?,?,?,1)').run(
      owner,
      agent.id,
      agent.sandboxProvider
    )
    await restart()
  }
  return {
    send,
    login,
    begin,
    upgrade,
    restart,
    state,
    agent,
    agents,
    created,
    db,
    seedInitialHost
  }
}
