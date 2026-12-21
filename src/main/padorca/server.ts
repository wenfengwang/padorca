import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { PaddockError } from '@paddockai/server'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  WEB_CLIENT_UPGRADE_PARAM,
  WEB_CLIENT_UPGRADE_VALUE
} from '../../shared/remote-runtime/pairing/web-origin-security'
import { REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES } from '../../shared/remote-runtime/remote-runtime-memory-limits'
import { createAuth, type Identity } from './auth'
import { account, assertAgent, createAgent, isAgentId, providers } from './auth/agents'
import type { Config } from './auth/config'
import { RequestError, signedOut, unavailable } from './auth/oauth'
import { serveWeb, webHeaders } from './auth/web'
import type { RuntimeContext } from './context'
import { createPairings, runtimePath, type RuntimePairing } from './pairing'

const invalid = () => new RequestError(400, 'bad_request', 'Invalid request.')

function publicError(error: unknown): RequestError {
  if (error instanceof RequestError) {
    return error
  }
  if (PaddockError.is(error)) {
    if (error.status === 401) {
      return signedOut()
    }
    if ([400, 403, 404, 409, 422, 429].includes(error.status)) {
      return new RequestError(error.status, 'paddock_refused', 'Paddock refused the request.')
    }
  }
  return unavailable()
}

function requestUrl(req: IncomingMessage, origin: URL, upgrade = false) {
  const source = req.headers.origin
  if (
    req.headersDistinct.host?.length !== 1 ||
    req.headers.host?.toLowerCase() !== origin.host ||
    ((upgrade || req.method === 'POST' || source !== undefined) && source !== origin.origin)
  ) {
    throw new RequestError(403, 'forbidden_origin', 'Use the Padorca origin.')
  }
  if (
    req.headers.authorization !== undefined ||
    !req.url?.startsWith('/') ||
    req.url.startsWith('//') ||
    req.url.includes('\\')
  ) {
    throw invalid()
  }
  const url = URL.parse(req.url, origin)
  if (!url || url.origin !== origin.origin || url.hash) {
    throw invalid()
  }
  if (
    url.pathname.startsWith('/api/') &&
    req.headers['sec-fetch-site'] &&
    req.headers['sec-fetch-site'] !== 'same-origin'
  ) {
    throw new RequestError(403, 'forbidden_origin', 'Use the Padorca origin.')
  }
  return url
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    throw invalid()
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > 4096) {
      req.resume()
      throw new RequestError(413, 'too_large', 'Request body is too large.')
    }
    chunks.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw invalid()
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

export function createPadorcaServer(
  config: Config,
  db: DatabaseSync,
  web: string,
  serveRuntime: (socket: WebSocket, context: RuntimeContext, pairing: RuntimePairing) => void
) {
  const { publicUrl } = config
  const headers = webHeaders(publicUrl)
  const pairings = createPairings(db, config)
  const active = new Map<
    WebSocket,
    { id: string; grantKey: string; close: (status: number) => void }
  >()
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
    if (
      request === 'GET /api/account' ||
      request === 'GET /api/sandbox-providers' ||
      request === 'POST /api/agents'
    ) {
      if (searchParams.size) {
        throw invalid()
      }
      const user = auth.identify(req)
      const body = req.method === 'POST' ? await readBody(req) : undefined
      await user.authorize(signal)
      const result =
        pathname === '/api/account'
          ? await account(user, signal)
          : pathname === '/api/sandbox-providers'
            ? { data: await providers(user, signal) }
            : await createAgent(user, body, signal)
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
    const expires = setTimeout(() => close(401), user.expires - Date.now()).unref()
    function close(status: number) {
      controller.abort()
      socket.close(status === 401 ? 4401 : status === 403 || status === 404 ? 4403 : 1011)
    }
    async function authorize(request: AbortSignal) {
      request.throwIfAborted()
      signal.throwIfAborted()
      checking ??= assertAgent(
        user,
        agentId,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      )
        .then(pairing.assertPaired)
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
    active.set(socket, { id: user.id, grantKey: user.grantKey, close })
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
      await assertAgent(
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
