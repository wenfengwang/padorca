import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import { jwtVerify } from 'jose'
import { onTestFinished, vi } from 'vitest'
import type { Identity } from '../auth'
import { readConfig } from '../auth/config'
import { RequestError } from '../auth/oauth'
import { createGitHub } from './index'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()

export function setup(enabled = true) {
  const db = new DatabaseSync(':memory:')
  const config = readConfig({
    PADORCA_PUBLIC_URL: 'https://orca.invalid',
    PADORCA_CLERK_OAUTH_ISSUER: 'https://clerk.invalid',
    PADORCA_CLERK_OAUTH_CLIENT_ID: 'test',
    PADORCA_CLERK_OAUTH_CLIENT_SECRET: 'test',
    PADORCA_KEY_SECRET: randomBytes(32).toString('hex'),
    PADORCA_CLOUD_API_URL: 'https://cloud.invalid',
    PADORCA_PADDOCK_BASE_URL: 'https://paddock.invalid',
    PADORCA_CONSOLE_URL: 'https://console.invalid',
    ...(enabled
      ? {
          PADORCA_GITHUB_APP_ID: '89',
          PADORCA_GITHUB_APP_SLUG: 'app',
          PADORCA_GITHUB_CLIENT_ID: 'github',
          PADORCA_GITHUB_CLIENT_SECRET: 'secret',
          PADORCA_GITHUB_PRIVATE_KEY: pem.replaceAll('\n', '\\n')
        }
      : {})
  })
  const signal = new AbortController().signal
  const agentId = 'agt_owned'
  const initialSecret = (): unknown => null
  const state = {
    owner: true,
    kind: 'e2b',
    next: 'sandbox',
    push: true,
    pull: true,
    foreign: false,
    scope: 42,
    org: false,
    limit: false,
    rejectUser: false,
    refreshDenied: false,
    loseOnMint: false,
    challenge: '',
    access: 'private-access',
    refresh: 'private-refresh',
    installed: 0,
    userCalls: 0,
    secret: initialSecret(),
    revoked: new Set<string>(),
    beforeMint: async () => {}
  }
  const paddock = new Paddock({
    baseUrl: config.paddock,
    credential: () => 'sdk-test',
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/v1/agents/agt_owned':
          return Response.json({
            id: agentId,
            projectId: 'prj_one',
            sandboxProvider: state.next,
            sandbox: { provider: 'sandbox', scope: 'deployment' }
          })
        case '/v1/projects/prj_one/sandbox-providers':
          return Response.json({
            data: [{ id: 'sandbox', scope: 'deployment', kind: state.kind }],
            nextCursor: null
          })
        case '/v1/agents/agt_owned/secrets/PADORCA_GITHUB_TOKEN':
          state.secret = request.method === 'DELETE' ? null : await request.json()
          return Response.json({})
        default:
          throw new Error('Unexpected Paddock request')
      }
    }
  })
  const user: Identity = {
    userId: 'alice',
    id: 'session',
    grantKey: 'grant',
    projectId: 'prj_one',
    expires: Date.now() + 86400000,
    boundAgentId: undefined,
    authorize: async () => {},
    assertLive: () => {},
    paddock
  }
  const github = createGitHub(db, config, async (identity, id, request) => {
    if (!state.owner || identity.userId !== 'alice' || id !== agentId) {
      throw new RequestError(403, 'not_owner', 'Denied')
    }
    return paddock.agent(id).get({ signal: request })
  })
  const offline: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const auth = request.headers.get('authorization')
    const ok = () => new Response(null, { status: 204 })
    if (request.redirect !== 'error') {
      throw new Error('Redirects must be forbidden')
    }
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const form = new URLSearchParams(await request.text())
      if (form.get('grant_type') === 'refresh_token') {
        if (state.refreshDenied || form.get('refresh_token') !== state.refresh) {
          return Response.json({ error: 'bad_refresh_token' })
        }
        state.access += '-new'
        state.refresh += '-new'
      } else if (
        createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url') !== state.challenge
      ) {
        return Response.json({ error: 'bad_verifier' })
      }
      return Response.json({
        access_token: state.access,
        refresh_token: state.refresh,
        expires_in: 3600
      })
    }
    if (url.origin !== 'https://api.github.com') {
      throw new Error('Unexpected origin')
    }
    if (url.pathname === '/installation/token' && request.method === 'DELETE') {
      state.revoked.add(auth?.slice(7) ?? '')
      return ok()
    }
    if (url.pathname === '/applications/github/token' && request.method === 'DELETE') {
      state.revoked.add((await request.json()).access_token)
      return ok()
    }
    if (url.pathname === '/app/installations/31/access_tokens') {
      await jwtVerify(auth?.slice(7) ?? '', publicKey, { issuer: 'github', algorithms: ['RS256'] })
      const body = await request.json()
      if (
        JSON.stringify(body.repository_ids) !== '[42]' ||
        Object.keys(body.permissions).join() !== 'contents'
      ) {
        return Response.json({}, { status: 403 })
      }
      await state.beforeMint()
      if (state.loseOnMint) {
        state.owner = false
      }
      return Response.json(
        {
          token: `private-install-${++state.installed}`,
          permissions: body.permissions,
          expires_at: new Date(Date.now() + 3600_000).toISOString()
        },
        { status: 201 }
      )
    }
    if (
      url.pathname === '/installation/repositories' &&
      auth === `Bearer private-install-${state.installed}`
    ) {
      return Response.json({ total_count: 1, repositories: [{ id: state.scope }] })
    }
    if (auth !== `Bearer ${state.access}` || state.rejectUser) {
      return Response.json({}, { status: 401 })
    }
    if (state.limit) {
      return Response.json({ message: 'Rate limit exceeded' }, { status: 403 })
    }
    switch (url.pathname) {
      case '/user':
        state.userCalls++
        return Response.json({ id: 17, login: 'person' })
      case '/user/installations':
        return Response.json({
          total_count: 1,
          installations: [
            {
              id: 31,
              app_id: 89,
              app_slug: 'app',
              suspended_at: null,
              account: { id: 17, type: state.org ? 'Organization' : 'User' },
              permissions: { contents: 'write' }
            }
          ]
        })
      case '/user/installations/31/repositories':
        return Response.json({
          total_count: 1,
          repositories: [
            {
              id: 42,
              owner: { id: state.foreign ? 55 : 17 },
              full_name: 'person/repo',
              archived: false,
              disabled: false,
              permissions: { pull: state.pull, push: state.push }
            }
          ]
        })
      default:
        throw new Error('Unexpected GitHub request')
    }
  }
  vi.stubGlobal('fetch', offline)
  onTestFinished(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    db.close()
  })
  const send = (action: string, body = {}, actor = user) =>
    github.request(actor, `/api/github/${action}`, { agentId, ...body }, signal)
  async function start() {
    const result = await send('connect')
    if (!('url' in result)) {
      throw new Error('Missing OAuth redirect')
    }
    const { searchParams } = new URL(result.url)
    state.challenge = searchParams.get('code_challenge') ?? ''
    return new URLSearchParams({ code: 'ok', state: searchParams.get('state') ?? '' })
  }
  async function login() {
    return github.callback(user, await start(), signal)
  }
  const select = (write = true) => send('select', { repositoryId: 42, write })
  return { state, github, user, agentId, db, signal, send, start, login, select }
}
