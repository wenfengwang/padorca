import { createHash } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Config } from './config'

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export const signedOut = () => new RequestError(401, 'unauthenticated', 'Sign in to Padorca.')
export const needsGrant = () =>
  new RequestError(403, 'grant_required', 'Connect a Paddock project to Padorca.')
export const unavailable = () => new RequestError(502, 'unavailable', 'Paddock is unavailable.')

export type Tokens = { access: string; refresh: string; expiresAt: number }
export type Grant = { id: string; projectId: string }

export const subjectPattern = /^[\w-]{1,128}$/
export const grantBody = lazyZodSchema(() =>
  z.object({
    id: z.string().regex(/^grt_[\w-]+$/),
    projectId: z.string().regex(/^prj_[\w-]+$/),
    app: z.literal('padorca')
  })
)

export function createOAuth(config: Config) {
  const keys = createRemoteJWKSet(new URL(`${config.issuer}/.well-known/jwks.json`))
  const callback = `${config.publicUrl.origin}/auth/callback`
  const resume = `${config.publicUrl.origin}/auth/continue`
  const client = `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`
  const tokenBody = z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    id_token: z.string().min(1).optional(),
    expires_in: z.number().positive()
  })

  function authorize(state: string, verifier: string) {
    const url = new URL(`${config.issuer}/oauth/authorize`)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: callback,
      scope: 'openid profile email offline_access',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256'
    }).toString()
    return url.href
  }

  async function exchange(
    input: { code: string; verifier: string } | { refresh: string; userId: string }
  ) {
    const response = await fetch(`${config.issuer}/oauth/token`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Basic ${Buffer.from(client).toString('base64')}`,
        accept: 'application/json'
      },
      body: new URLSearchParams(
        'code' in input
          ? {
              grant_type: 'authorization_code',
              code: input.code,
              code_verifier: input.verifier,
              redirect_uri: callback
            }
          : { grant_type: 'refresh_token', refresh_token: input.refresh }
      )
    })
    if (response.status === 400 || response.status === 401) {
      throw signedOut()
    }
    if (response.status !== 200) {
      throw unavailable()
    }
    const data = tokenBody.parse(await response.json())
    let userId = 'userId' in input ? input.userId : undefined
    if (data.id_token) {
      const { payload } = await jwtVerify(data.id_token, keys, {
        algorithms: ['RS256'],
        issuer: config.issuer,
        audience: config.clientId,
        requiredClaims: ['exp', 'sub']
      })
      if (
        typeof payload.sub !== 'string' ||
        !subjectPattern.test(payload.sub) ||
        (userId && payload.sub !== userId) ||
        (payload.azp !== undefined && payload.azp !== config.clientId)
      ) {
        throw signedOut()
      }
      userId = payload.sub
    }
    const refresh = data.refresh_token ?? ('refresh' in input ? input.refresh : undefined)
    if (!userId || !refresh) {
      throw signedOut()
    }
    const tokens: Tokens = {
      access: data.access_token,
      refresh,
      expiresAt: Date.now() + data.expires_in * 1000
    }
    return { userId, tokens }
  }

  async function grant(
    access: string,
    signal: AbortSignal,
    binding = false
  ): Promise<Grant | { grantUrl: string }> {
    const url = new URL(`${config.cloud}/apps/grant`)
    if (binding) {
      url.searchParams.set('return_to', resume)
    }
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { authorization: `Bearer ${access}`, accept: 'application/json' }
    })
    if (response.status === 200) {
      const result = grantBody.safeParse(await response.json())
      if (!result.success) {
        throw needsGrant()
      }
      return { id: result.data.id, projectId: result.data.projectId }
    }
    if (response.status === 401) {
      throw signedOut()
    }
    if (response.status === 403) {
      throw needsGrant()
    }
    if (response.status !== 404) {
      throw unavailable()
    }
    if (!binding) {
      throw needsGrant()
    }
    const details = (await response.json())?.error?.details
    const target = typeof details?.grantUrl === 'string' && URL.parse(details.grantUrl)
    if (
      details?.reason !== 'grant_required' ||
      !target ||
      target.origin !== config.consoleOrigin ||
      target.username ||
      target.password ||
      target.pathname !== '/apps/padorca/authorize' ||
      target.searchParams.get('return_to') !== resume ||
      target.searchParams.size !== 1 ||
      target.hash
    ) {
      throw needsGrant()
    }
    return { grantUrl: target.href }
  }

  return { authorize, exchange, grant }
}
