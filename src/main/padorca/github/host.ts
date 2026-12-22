import { PaddockError, type Agent } from '@paddockai/server'
import type { GitHubRepository, GitHubStatus } from '../../../shared/padorca/github'
import type { Identity } from '../auth'
import { RequestError } from '../auth/oauth'
import { AccessLost, type createApp } from './app'
import type { Account, createStore } from './store'

const secret = 'PADORCA_GITHUB_TOKEN'
export type AssertHost = (user: Identity, id: string, signal: AbortSignal) => Promise<Agent>
type Selection = { repositoryId: number; write: boolean }
type Dependencies = {
  app: ReturnType<typeof createApp>
  store: ReturnType<typeof createStore>
  assertHost: AssertHost
  installUrl: string
}

export function hostAccess(
  { app, store, assertHost, installUrl }: Dependencies,
  user: Identity,
  agentId: string,
  signal: AbortSignal
) {
  const record = store.forHost(user, agentId)
  const secrets = user.paddock.agent(agentId).secrets

  async function supported(agent: Agent) {
    if (agent.sandboxProvider !== agent.sandbox.provider) {
      return false
    }
    const providers = await user.paddock
      .project(user.projectId)
      .sandboxProviders.list({ limit: 200 }, { signal })
      .all()
    user.assertLive()
    return providers.some(
      (provider) =>
        provider.kind === 'e2b' &&
        provider.scope === agent.sandbox.scope &&
        provider.id === agent.sandboxProvider
    )
  }

  async function clearLease(account: Account) {
    if (!account.lease) {
      return
    }
    account.lease.active = false
    record.save(account)
    const cleanup = await Promise.allSettled([
      app.revoke(account.lease, signal),
      secrets.delete(secret, { signal }).catch((error: unknown) => {
        if (!PaddockError.is(error) || error.status !== 404) {
          throw error
        }
      })
    ])
    if (cleanup.some((entry) => entry.status === 'rejected')) {
      throw new RequestError(
        502,
        'github_cleanup',
        'Could not confirm removal of GitHub access. Retry disconnecting.'
      )
    }
    account.lease = null
    record.save(account)
  }

  async function disconnect(account: Account) {
    account.disconnecting = true
    record.save(account)
    await clearLease(account)
    await app.revokeUser(account.tokens, signal)
    record.remove()
  }

  async function install(account: Account, installationId: number, selection: Selection) {
    const lease = await app.mint(installationId, selection.repositoryId, selection.write, signal)
    try {
      await clearLease(account)
      const agent = await assertHost(user, agentId, signal)
      if (!(await supported(agent))) {
        throw new RequestError(409, 'github_provider', 'GitHub requires a personal E2B host.')
      }
      signal.throwIfAborted()
      account.lease = { ...lease, ...selection, installationId, active: false }
      record.save(account)
      await secrets.set(
        secret,
        {
          value: lease.token,
          hosts: [{ host: 'github.com', auth: 'basic', username: 'x-access-token' }]
        },
        { signal }
      )
      signal.throwIfAborted()
      user.assertLive()
      account.lease.active = true
      record.save(account)
    } catch (error) {
      await app.revoke(lease, AbortSignal.timeout(10_000)).catch(() => {})
      throw error
    }
  }

  async function reconcile(account: Account, selection?: Selection): Promise<GitHubStatus> {
    if (account.tokens.expires <= Date.now() + 300_000) {
      account.tokens = await app.exchange({ refresh: account.tokens.refresh }, signal)
      record.save(account)
    }
    const identity = await app.identity(account.tokens.access, signal)
    if (identity.id !== account.id) {
      throw new AccessLost()
    }
    const { installationId, choices } = await app.repositories(
      identity.id,
      account.tokens.access,
      signal
    )
    const current = account.lease
    let selected: GitHubRepository | null = null
    const target =
      selection ??
      (current?.active && current.installationId === installationId ? current : undefined)
    const repository = choices.find((repo) => repo.id === target?.repositoryId)
    if (
      current &&
      (current.installationId !== installationId ||
        !choices.some((repo) => repo.id === current.repositoryId && (!current.write || repo.write)))
    ) {
      await clearLease(account)
    }
    if (selection && (!repository || (selection.write && !repository.write))) {
      throw new RequestError(
        403,
        'github_repository',
        'Select a personal repository with the requested access.'
      )
    }
    if (repository && target && installationId) {
      const write = target.write && repository.write
      if (
        !current?.active ||
        current.repositoryId !== repository.id ||
        current.installationId !== installationId ||
        current.write !== write ||
        current.expires <= Date.now() + 600_000
      ) {
        await install(account, installationId, { repositoryId: repository.id, write })
      }
      selected = { ...repository, write }
    } else {
      await clearLease(account)
    }
    return {
      state: 'authorized',
      login: identity.login,
      installUrl,
      repositories: choices,
      selected
    }
  }

  async function update(
    action: 'status' | 'select' | 'disconnect' | 'watch',
    selection?: Selection
  ): Promise<GitHubStatus> {
    const agent = await assertHost(user, agentId, signal)
    const account = record.read()
    if (action === 'watch' && account?.grant !== user.grantKey) {
      return { state: 'disconnected' }
    }
    if (
      action === 'disconnect' ||
      account?.disconnecting ||
      (account && account.grant !== user.grantKey)
    ) {
      if (account) {
        await disconnect(account)
      }
      return { state: 'disconnected' }
    }
    if (!(await supported(agent))) {
      if (account) {
        await disconnect(account)
      }
      return { state: 'unsupported' }
    }
    if (!account || (action === 'watch' && !account.lease)) {
      return { state: 'disconnected' }
    }
    try {
      const status = await reconcile(account, selection)
      user.assertLive()
      return status
    } catch (error) {
      if (!(error instanceof AccessLost)) {
        throw error
      }
      await disconnect(account)
      return { state: 'reconnect' }
    }
  }

  async function assertAvailable() {
    const agent = await assertHost(user, agentId, signal)
    if (record.read() || !(await supported(agent))) {
      throw new RequestError(409, 'github_host', 'Select an unconnected personal E2B host.')
    }
  }

  return { assertAvailable, update, record }
}
