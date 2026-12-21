import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import type { Config } from './config'
import { createOAuth, needsGrant, RequestError, type Grant } from './oauth'
import { createStore, randomId } from './store'

export function createAuth(
  db: DatabaseSync,
  config: Config,
  onRevoke: (id: string, status: number, revokedGrant?: string) => void
) {
  const oauth = createOAuth(config)
  const store = createStore(db, config)
  const refreshing = new Map<string, Promise<string>>()
  const grantKey = (userId: string, grant: Grant) =>
    JSON.stringify([config.issuer, config.clientId, userId, grant.projectId, grant.id])
  const host = config.hostBinding
  const hostGrantKey =
    host && grantKey(host.userId, { id: host.grantId, projectId: host.projectId })

  function revoke(id: string, status = 401) {
    if (id) {
      const account = status === 403 ? store.read('account', id).value : null
      store.revoke(id)
      onRevoke(id, status, account?.grant ? grantKey(account.userId, account.grant) : undefined)
    }
  }

  function login(req: IncomingMessage, res: ServerResponse) {
    const state = randomId()
    const verifier = randomId()
    store.revoke(store.key(req, 'login'))
    store.issue(res, 'login', { state, verifier }, 600)
    return oauth.authorize(state, verifier)
  }

  async function callback(
    req: IncomingMessage,
    res: ServerResponse,
    query: URLSearchParams,
    signal: AbortSignal
  ) {
    const key = store.key(req, 'login')
    const { state, verifier } = store.read('login', key).value
    const reply = query.get('state')
    const code = query.get('code')
    if (
      !reply ||
      !/^[\w-]{43}$/.test(reply) ||
      !timingSafeEqual(Buffer.from(reply), Buffer.from(state)) ||
      query.getAll('state').length !== 1 ||
      !code ||
      query.getAll('code').length !== 1 ||
      query.has('error')
    ) {
      throw new RequestError(400, 'invalid_login', 'Restart sign-in.')
    }
    store.revoke(key)
    store.clear(res, 'login')
    const user = await oauth.exchange({ code, verifier })
    const grant = await oauth.grant(user.tokens.access, signal, true)
    signal.throwIfAborted()
    revoke(store.key(req, 'account'))
    if ('grantUrl' in grant) {
      store.issue(res, 'account', { ...user, grant: null }, 1800)
      return grant.grantUrl
    }
    store.issue(res, 'account', { ...user, grant }, 7 * 86400)
    return '/'
  }

  function logout(req: IncomingMessage, res: ServerResponse) {
    revoke(store.key(req, 'account'))
    store.revoke(store.key(req, 'login'))
    store.clear(res, 'login')
    store.clear(res, 'account')
  }

  async function credential(id: string, stale?: string): Promise<string> {
    const { tokens, userId } = store.read('account', id).value
    if (stale === undefined ? tokens.expiresAt > Date.now() + 30_000 : tokens.access !== stale) {
      return tokens.access
    }
    const active = refreshing.get(id)
    if (active) {
      return active
    }
    const refresh = oauth
      .exchange({ refresh: tokens.refresh, userId })
      .then((updated) => {
        store.renew(id, updated.tokens)
        return updated.tokens.access
      })
      .catch((error: unknown) => {
        if (error instanceof RequestError && error.status === 401) {
          revoke(id)
        }
        throw error
      })
      .finally(() => refreshing.delete(id))
    refreshing.set(id, refresh)
    return refresh
  }

  async function check(id: string, signal: AbortSignal, binding = false) {
    const access = await credential(id)
    try {
      const grant = await oauth.grant(access, signal, binding).catch(async (error: unknown) => {
        if (!(error instanceof RequestError) || error.status !== 401) {
          throw error
        }
        return oauth.grant(await credential(id, access), signal, binding)
      })
      const user = store.read('account', id).value
      if ('grantUrl' in grant) {
        return null
      }
      if (!binding && (user.grant?.id !== grant.id || user.grant.projectId !== grant.projectId)) {
        throw needsGrant()
      }
      return { ...user, grant }
    } catch (error) {
      if (error instanceof RequestError && (error.status === 401 || error.status === 403)) {
        revoke(id, error.status)
      }
      throw error
    }
  }

  async function resume(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
    const id = store.key(req, 'account')
    if (store.read('account', id).value.grant) {
      throw needsGrant()
    }
    const user = await check(id, signal, true)
    if (user) {
      revoke(id)
      store.issue(res, 'account', user, 7 * 86400)
    }
    return '/'
  }

  function identify(req: IncomingMessage) {
    const id = store.key(req, 'account')
    const { value, expires } = store.read('account', id)
    if (!value.grant) {
      throw needsGrant()
    }
    const authorize = async (signal: AbortSignal) => {
      if (!(await check(id, signal))) {
        throw needsGrant()
      }
    }
    const paddock = new Paddock({
      baseUrl: config.paddock,
      credential: () => credential(id),
      renew:
        req.method === 'GET'
          ? async (stale) => {
              await credential(id, stale)
              await authorize(AbortSignal.timeout(15_000))
            }
          : undefined,
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
      maxRetries: 0
    })
    const binding = grantKey(value.userId, value.grant)
    function assertLive() {
      const current = store.read('account', id).value
      if (!current.grant || grantKey(current.userId, current.grant) !== binding) {
        throw needsGrant()
      }
    }
    return {
      id,
      expires,
      grantKey: binding,
      boundAgentId: binding === hostGrantKey ? host?.agentId : undefined,
      userId: value.userId,
      projectId: value.grant.projectId,
      paddock,
      authorize,
      assertLive
    }
  }

  return { login, callback, resume, logout, identify }
}

export type Identity = ReturnType<ReturnType<typeof createAuth>['identify']>
