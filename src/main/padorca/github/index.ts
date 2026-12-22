import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { GitHubStatus } from '../../../shared/padorca/github'
import type { Identity } from '../auth'
import { isAgentId } from '../auth/agents'
import type { Config } from '../auth/config'
import { RequestError } from '../auth/oauth'
import { randomId } from '../auth/store'
import { createApp } from './app'
import { hostAccess, type AssertHost } from './host'
import { createStore } from './store'

type Flow = { session: string; grant: string; state: string; verifier: string; expires: number }
const invalid = () => new RequestError(400, 'github_invalid', 'Restart GitHub sign-in.')
const disabled = () =>
  new RequestError(409, 'github_unconfigured', 'GitHub is not configured on this server.')

export function createGitHub(db: DatabaseSync, config: Config, assertHost: AssertHost) {
  const github = config.github
  const dependencies = github && {
    assertHost,
    app: createApp(github, config.publicUrl.origin),
    store: createStore(db, config, github),
    installUrl: `https://github.com/apps/${github.slug}/installations/new`
  }
  const flows = new Map<string, Flow>()
  const host = z.strictObject({ agentId: z.string().refine(isAgentId) })
  const select = host.extend({ repositoryId: z.number().int().positive(), write: z.boolean() })

  async function request(
    user: Identity,
    path: string,
    body: unknown,
    signal: AbortSignal
  ): Promise<GitHubStatus | { url: string }> {
    const input = (path === '/api/github/select' ? select : host).safeParse(body)
    if (!input.success) {
      throw invalid()
    }
    if (!dependencies) {
      if (path === '/api/github/status') {
        await user.authorize(signal)
        return { state: 'unconfigured' }
      }
      throw disabled()
    }
    const { agentId } = input.data
    const { store, app } = dependencies
    return store.run(agentId, async () => {
      signal.throwIfAborted()
      const access = hostAccess(dependencies, user, agentId, signal)
      async function update(action: 'status' | 'select' | 'disconnect') {
        try {
          return await access.update(action, action === 'select' ? select.parse(body) : undefined)
        } finally {
          groups.get(JSON.stringify([agentId, user.grantKey]))?.schedule()
        }
      }
      switch (path) {
        case '/api/github/status':
          return update('status')
        case '/api/github/select':
          return update('select')
        case '/api/github/disconnect': {
          const result = await update('disconnect')
          flows.delete(agentId)
          return result
        }
        case '/api/github/connect': {
          await access.assertAvailable()
          for (const [id, flow] of flows) {
            if (flow.expires <= Date.now()) {
              flows.delete(id)
            }
          }
          const state = randomId()
          const verifier = randomId()
          flows.set(agentId, {
            session: user.id,
            grant: user.grantKey,
            state,
            verifier,
            expires: Date.now() + 600_000
          })
          return { url: app.authorize(state, verifier) }
        }
        default:
          throw invalid()
      }
    })
  }

  async function callback(user: Identity, query: URLSearchParams, signal: AbortSignal) {
    if (!dependencies) {
      throw disabled()
    }
    const code = query.get('code')
    const state = query.get('state')
    if (!code || !state || query.size !== 2 || code.length > 512) {
      throw invalid()
    }
    const match = [...flows].find(
      ([, flow]) => flow.state === state && flow.session === user.id && flow.grant === user.grantKey
    )
    if (!match) {
      throw invalid()
    }
    const [agentId, flow] = match
    const { store, app } = dependencies
    return store.run(agentId, async () => {
      if (flow.expires <= Date.now() || flows.get(agentId) !== flow) {
        throw invalid()
      }
      flows.delete(agentId)
      const access = hostAccess(dependencies, user, agentId, signal)
      await access.assertAvailable()
      const tokens = await app.exchange({ code, verifier: flow.verifier }, signal)
      try {
        const { id, login } = await app.identity(tokens.access, signal)
        signal.throwIfAborted()
        user.assertLive()
        access.record.save({
          grant: user.grantKey,
          id,
          login,
          tokens,
          lease: null,
          disconnecting: false
        })
        return '/#github-connected'
      } catch (error) {
        await app.revokeUser(tokens, AbortSignal.timeout(10_000)).catch(() => {})
        throw error
      }
    })
  }

  type Group = {
    clients: Map<AbortSignal, Identity>
    schedule: () => void
    stop: () => void
  }
  const groups = new Map<string, Group>()

  function watch(user: Identity, agentId: string, signal: AbortSignal) {
    if (!dependencies || signal.aborted) {
      return
    }
    const { store } = dependencies
    const key = JSON.stringify([agentId, user.grantKey])
    let group = groups.get(key)
    if (!group) {
      const clients = new Map<AbortSignal, Identity>()
      const controller = new AbortController()
      const record = store.forHost(user, agentId)
      let timer: NodeJS.Timeout | undefined
      let retries = 0
      function currentLease() {
        if (controller.signal.aborted) {
          return null
        }
        try {
          const account = record.read()
          return account?.grant === user.grantKey && account.lease ? account : null
        } catch {
          return null
        }
      }
      function schedule() {
        clearTimeout(timer)
        const account = currentLease()
        if (!account?.lease) {
          retries = 0
          return
        }
        const renewAt = Math.min(account.tokens.expires - 300_000, account.lease.expires - 600_000)
        const delay = retries
          ? Math.min(600_000, 30_000 * 2 ** (retries - 1))
          : Math.max(30_000, renewAt - Date.now())
        timer = setTimeout(refresh, delay).unref()
      }
      function refresh() {
        void store.run(agentId, async () => {
          const owner = clients.values().next().value
          if (!owner || !dependencies || !currentLease()) {
            return
          }
          try {
            const timeout = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
            await hostAccess(dependencies, owner, agentId, timeout).update('watch')
            retries = 0
          } catch {
            retries++
          }
          schedule()
        })
      }
      group = {
        clients,
        schedule,
        stop() {
          clearTimeout(timer)
          controller.abort()
          groups.delete(key)
        }
      }
      groups.set(key, group)
      queueMicrotask(refresh)
    }
    group.clients.set(signal, user)
    signal.addEventListener(
      'abort',
      () => {
        group.clients.delete(signal)
        if (!group.clients.size) {
          group.stop()
        }
      },
      { once: true }
    )
  }

  function forgetAgent(user: Identity, agentId: string) {
    if (!dependencies) {
      return
    }
    flows.delete(agentId)
    groups.get(JSON.stringify([agentId, user.grantKey]))?.stop()
    const { app, store } = dependencies
    const record = store.forHost(user, agentId)
    try {
      const account = record.read()
      if (account) {
        const signal = AbortSignal.timeout(15_000)
        if (account.lease) {
          void app.revoke(account.lease, signal).catch(() => {})
        }
        void app.revokeUser(account.tokens, signal).catch(() => {})
      }
    } finally {
      record.forget()
    }
  }

  return { request, callback, watch, forgetAgent }
}
