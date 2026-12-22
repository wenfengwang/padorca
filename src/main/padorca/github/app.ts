import { createHash } from 'node:crypto'
import { SignJWT } from 'jose'
import { z } from 'zod'
import type { GitHubRepository } from '../../../shared/padorca/github'
import { RequestError } from '../auth/oauth'
import type { GitHubConfig } from './config'

export type UserTokens = { access: string; refresh: string; expires: number }
export type Lease = { token: string; expires: number }
export class AccessLost extends Error {}

const api = 'https://api.github.com'
const unavailable = () =>
  new RequestError(502, 'github_unavailable', 'Could not verify GitHub access.')

async function send(url: string, signal: AbortSignal, init: RequestInit) {
  try {
    return await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })
  } catch {
    throw unavailable()
  }
}

async function parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const result = schema.safeParse(await response.json().catch(() => null))
  if (!result.success) {
    throw unavailable()
  }
  return result.data
}

function headers(bearer: string) {
  return { authorization: `Bearer ${bearer}`, accept: 'application/vnd.github+json' }
}

async function get(path: string, bearer: string, signal: AbortSignal) {
  const response = await send(api + path, signal, { headers: headers(bearer) })
  if (response.status === 403) {
    const reason = await response.json().catch(() => null)
    if (
      response.headers.has('retry-after') ||
      response.headers.get('x-ratelimit-remaining') === '0' ||
      /rate limit|abuse/i.test(reason?.message ?? '')
    ) {
      throw unavailable()
    }
  }
  if ([401, 403, 404].includes(response.status)) {
    throw new AccessLost()
  }
  if (!response.ok) {
    throw unavailable()
  }
  return response
}

async function list<T>(
  path: string,
  key: 'installations' | 'repositories',
  schema: z.ZodType<T>,
  access: string,
  signal: AbortSignal
) {
  const items: T[] = []
  for (let page = 1; ; page++) {
    const response = await get(`${path}?per_page=100&page=${page}`, access, signal)
    const data = await parse(
      response,
      z.object({
        total_count: z.number().int().nonnegative(),
        installations: z.array(schema).optional(),
        repositories: z.array(schema).optional()
      })
    )
    const batch = data[key]
    if (!batch) {
      throw unavailable()
    }
    items.push(...batch)
    if (items.length >= data.total_count) {
      return items
    }
    if (!batch.length) {
      throw unavailable()
    }
  }
}

export function createApp(config: GitHubConfig, origin: string) {
  const token = z.string().min(1).max(16384).regex(/^\S+$/)
  const id = z.number().int().positive()
  const { clientId, clientSecret } = config
  const redirectUri = `${origin}/auth/github/callback`

  function authorize(state: string, verifier: string) {
    const url = new URL('https://github.com/login/oauth/authorize')
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256'
    }).toString()
    return url.href
  }

  async function exchange(
    input: { code: string; verifier: string } | { refresh: string },
    signal: AbortSignal
  ): Promise<UserTokens> {
    const response = await send('https://github.com/login/oauth/access_token', signal, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        ...('code' in input
          ? { code: input.code, code_verifier: input.verifier, redirect_uri: redirectUri }
          : { grant_type: 'refresh_token', refresh_token: input.refresh })
      })
    })
    if (response.status >= 500 || response.status === 429 || response.status === 403) {
      throw unavailable()
    }
    const result = z
      .object({
        access_token: token,
        refresh_token: token,
        expires_in: z.number().int().positive()
      })
      .safeParse(await response.json().catch(() => null))
    if (!response.ok || !result.success) {
      throw new AccessLost()
    }
    return {
      access: result.data.access_token,
      refresh: result.data.refresh_token,
      expires: Date.now() + result.data.expires_in * 1000
    }
  }

  async function identity(access: string, signal: AbortSignal) {
    return parse(await get('/user', access, signal), z.object({ id, login: z.string().min(1) }))
  }

  async function repositories(userId: number, access: string, signal: AbortSignal) {
    const installations = await list(
      '/user/installations',
      'installations',
      z.object({
        id,
        app_id: id,
        app_slug: z.string(),
        suspended_at: z.string().nullable(),
        account: z.object({ id, type: z.string() }).nullable(),
        permissions: z.object({ contents: z.string().optional() })
      }),
      access,
      signal
    )
    const installation = installations.find(
      (item) =>
        item.app_id === config.appId &&
        item.app_slug === config.slug &&
        item.suspended_at === null &&
        item.account?.type === 'User' &&
        item.account.id === userId &&
        (item.permissions.contents === 'read' || item.permissions.contents === 'write')
    )
    const choices: GitHubRepository[] = []
    if (installation) {
      const repos = await list(
        `/user/installations/${installation.id}/repositories`,
        'repositories',
        z.object({
          id,
          full_name: z.string().min(1),
          owner: z.object({ id }),
          archived: z.boolean(),
          disabled: z.boolean(),
          permissions: z.object({ pull: z.boolean(), push: z.boolean() }).optional()
        }),
        access,
        signal
      )
      for (const repo of repos) {
        if (repo.owner.id === userId && !repo.disabled && repo.permissions?.pull) {
          choices.push({
            id: repo.id,
            name: repo.full_name,
            write:
              installation.permissions.contents === 'write' &&
              !repo.archived &&
              repo.permissions.push
          })
        }
      }
    }
    return { installationId: installation?.id, choices }
  }

  async function mint(
    installationId: number,
    repositoryId: number,
    write: boolean,
    signal: AbortSignal
  ): Promise<Lease> {
    const now = Math.floor(Date.now() / 1000)
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(clientId)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 540)
      .sign(config.key)
    const contents = write ? 'write' : 'read'
    const response = await send(
      `${api}/app/installations/${installationId}/access_tokens`,
      signal,
      {
        method: 'POST',
        headers: { ...headers(jwt), 'content-type': 'application/json' },
        body: JSON.stringify({ repository_ids: [repositoryId], permissions: { contents } })
      }
    )
    if (!response.ok) {
      throw unavailable()
    }
    const data = await parse(
      response,
      z.object({ token, expires_at: z.string(), permissions: z.unknown() })
    )
    const expires = Date.parse(data.expires_at)
    const lease = { token: data.token, expires }
    try {
      const permissions = z.strictObject({
        contents: z.literal(contents),
        metadata: z.literal('read').optional()
      })
      if (
        !permissions.safeParse(data.permissions).success ||
        !(expires > Date.now() && expires <= Date.now() + 3_660_000)
      ) {
        throw unavailable()
      }
      await parse(
        await get('/installation/repositories?per_page=2', data.token, signal),
        z.object({
          total_count: z.literal(1),
          repositories: z.array(z.object({ id: z.literal(repositoryId) })).length(1)
        })
      )
      return lease
    } catch {
      await revoke(lease, AbortSignal.timeout(10_000)).catch(() => {})
      throw unavailable()
    }
  }

  async function revoke(lease: Lease, signal: AbortSignal) {
    if (lease.expires <= Date.now()) {
      return
    }
    const response = await send(`${api}/installation/token`, signal, {
      method: 'DELETE',
      headers: headers(lease.token)
    })
    if (response.status !== 204 && response.status !== 401) {
      throw unavailable()
    }
  }

  async function revokeUser(tokens: UserTokens, signal: AbortSignal) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    const response = await send(`${api}/applications/${clientId}/token`, signal, {
      method: 'DELETE',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/json',
        accept: 'application/vnd.github+json'
      },
      body: JSON.stringify({ access_token: tokens.access })
    })
    if (response.status !== 204 && response.status !== 404) {
      throw unavailable()
    }
  }

  return { authorize, exchange, identity, repositories, mint, revoke, revokeUser }
}
