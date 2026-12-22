import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  WEB_CLIENT_UPGRADE_PARAM,
  WEB_CLIENT_UPGRADE_VALUE
} from '../../shared/remote-runtime/pairing/web-origin-security'
import { REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES } from '../../shared/remote-runtime/remote-runtime-memory-limits'
import { createAuth, type Identity } from './auth'
import { createHosts, isAgentId } from './auth/agents'
import type { Config } from './auth/config'
import { hostRoutes } from './auth/host-routes'
import { invalid, json, publicError, readBody, requestUrl } from './auth/http'
import { createGitHub } from './github'
import { serveWeb, webHeaders } from './auth/web'
import type { RuntimeContext } from './context'
import { createPairings, runtimePath, type RuntimePairing } from './pairing'

export function createPadorcaServer(
  config: Config,
  db: DatabaseSync,
  web: string,
  serveRuntime: (socket: WebSocket, context: RuntimeContext, pairing: RuntimePairing) => void
) {
  const { publicUrl } = config
  const headers = webHeaders(publicUrl)
  const hosts = createHosts(db, config)
  const pairings = createPairings(db, config, hosts)
  const github = createGitHub(db, config, hosts.assertAgent)
  const active = new Map<
    WebSocket,
    { id: string; agentId: string; grantKey: string; close: (status: number) => void }
  >()
  const routes = hostRoutes(hosts, (user, agentId) => {
    pairings.revokeHost(agentId)
    github.forgetAgent(user, agentId)
    for (const client of active.values()) {
      if (client.agentId === agentId) {
        client.close(403)
      }
    }
  })
  const auth = createAuth(db, config, (id, status, revokedGrant) => {
    for (const client of active.values()) {
      if (client.id === id || client.grantKey === revokedGrant) {
        client.close(status)
      }
    }
    if (revokedGrant) {
      pairings.revokeGrant(revokedGrant)
    }
  })
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES
  })

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = requestUrl(req, publicUrl)
    const request = `${req.method} ${pathname}`
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
    if (
      request === 'GET /auth/callback' ||
      request === 'GET /auth/login' ||
      request === 'GET /auth/continue'
    ) {
      if (pathname !== '/auth/callback' && searchParams.size) {
        throw invalid()
      }
      const location =
        pathname === '/auth/login'
          ? auth.login(req, res)
          : pathname === '/auth/callback'
            ? await auth.callback(req, res, searchParams, signal)
            : await auth.resume(req, res, signal)
      res.writeHead(302, { Location: location }).end()
      return
    }
    if (request === 'POST /auth/logout') {
      if (searchParams.size) {
        throw invalid()
      }
      auth.logout(req, res)
      res.writeHead(204).end()
      return
    }
    if (request === 'POST /api/pairing') {
      if (req.url !== '/api/pairing') {
        throw invalid()
      }
      const user = auth.identify(req)
      json(res, 200, await pairings.issue(user, await readBody(req), signal))
      return
    }
    if (request === 'GET /auth/github/callback') {
      let location: string
      try {
        location = await github.callback(auth.identify(req), searchParams, signal)
      } catch {
        location = '/#github-error'
      }
      res.writeHead(302, { Location: location }).end()
      return
    }
    if (/^POST \/api\/github\/(status|connect|select|disconnect)$/.test(request)) {
      if (req.url !== pathname) {
        throw invalid()
      }
      json(
        res,
        200,
        await github.request(auth.identify(req), pathname, await readBody(req), signal)
      )
      return
    }
    const route = routes.get(request)
    if (route) {
      if (req.url !== pathname) {
        throw invalid()
      }
      const user = auth.identify(req)
      const body = req.method === 'POST' ? await readBody(req) : undefined
      await user.authorize(signal)
      const result = await route(user, body, signal)
      user.assertLive()
      json(res, 200, result)
      return
    }
    await serveWeb(web, pathname, req, res)
  }

  const server = createServer((req, res) => {
    res.setHeaders(headers)
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy()
        return
      }
      const { status, code, message } = publicError(error)
      json(res, status, { error: { code, message } })
    })
  })

  function connect(socket: WebSocket, user: Identity, agentId: string, pairing: RuntimePairing) {
    const controller = new AbortController()
    const { signal } = controller
    let next: NodeJS.Timeout
    let checking: Promise<void> | undefined
    let watching = false
    const expires = setTimeout(() => close(401), user.expires - Date.now()).unref()
    function close(status: number) {
      controller.abort()
      socket.close(status === 401 ? 4401 : status === 403 || status === 404 ? 4403 : 1011)
    }
    async function authorize(request: AbortSignal) {
      request.throwIfAborted()
      signal.throwIfAborted()
      checking ??= hosts
        .assertAgent(user, agentId, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
        .then(() => {
          pairing.assertPaired()
          signal.throwIfAborted()
          if (!watching) {
            watching = true
            github.watch(user, agentId, signal)
          }
        })
        .catch((error: unknown) => {
          close(publicError(error).status)
          throw error
        })
        .finally(() => {
          checking = undefined
        })
      await checking
      request.throwIfAborted()
    }
    function monitor() {
      if (!signal.aborted) {
        next = setTimeout(() => {
          void authorize(signal).then(monitor, () => {})
        }, 30_000).unref()
      }
    }
    active.set(socket, { id: user.id, agentId, grantKey: user.grantKey, close })
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(next)
        clearTimeout(expires)
        active.delete(socket)
      },
      { once: true }
    )
    socket.once('close', () => controller.abort())
    socket.once('error', () => controller.abort())
    monitor()
    const { paddock, projectId, userId } = user
    const context: RuntimeContext = {
      db,
      userId,
      projectId,
      agentId,
      agent: paddock.agent(agentId),
      paddock,
      signal,
      authorize
    }
    serveRuntime(socket, context, pairing)
  }

  server.on('upgrade', (req, socket, head) => {
    const connection = new AbortController()
    socket.once('error', () => socket.destroy())
    socket.once('close', () => connection.abort())
    async function upgrade() {
      const url = requestUrl(req, publicUrl, true)
      const agentId = url.searchParams.get('agentId')
      if (!agentId || !isAgentId(agentId)) {
        throw invalid()
      }
      const target = runtimePath(agentId)
      if (
        req.method !== 'GET' ||
        (req.url !== target &&
          req.url !== `${target}&${WEB_CLIENT_UPGRADE_PARAM}=${WEB_CLIENT_UPGRADE_VALUE}`) ||
        req.headers['sec-websocket-protocol'] !== undefined
      ) {
        throw invalid()
      }
      const user = auth.identify(req)
      await hosts.assertAgent(
        user,
        agentId,
        AbortSignal.any([connection.signal, AbortSignal.timeout(30_000)])
      )
      if (!socket.destroyed) {
        const pairing = pairings.connection(user, agentId)
        sockets.handleUpgrade(req, socket, head, (ws) => connect(ws, user, agentId, pairing))
      }
    }
    void upgrade().catch((error: unknown) => {
      const { status } = publicError(error)
      if (!socket.destroyed) {
        socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
        )
      }
    })
  })
  return server
}
