import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { readGitHubConfig } from '../github/config'
import { isAgentId } from './agents'
import { grantBody, subjectPattern } from './oauth'

const hostBinding = lazyZodSchema(() =>
  z.strictObject({
    userId: z.string().regex(subjectPattern),
    projectId: grantBody.shape.projectId,
    grantId: grantBody.shape.id,
    agentId: z.string().refine(isAgentId)
  })
)

function readHostBinding(origin: string, raw: string | undefined) {
  if (origin !== 'https://orca.paddockai.dev' || raw === undefined) {
    return undefined
  }
  try {
    return hostBinding.parse(JSON.parse(raw))
  } catch {
    throw new Error('Invalid PADORCA_HOST_BINDING')
  }
}

function loopback(host: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)
}

export function readConfig(env: NodeJS.ProcessEnv) {
  function required(name: string): string {
    const value = env[name]?.trim()
    if (!value) {
      throw new Error(`${name} is required`)
    }
    return value
  }

  function endpoint(name: string, allowPath = false): string {
    const url = URL.parse(required(name))
    if (
      !url ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname))) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (!allowPath && url.pathname !== '/')
    ) {
      throw new Error(`${name} must use HTTPS or local loopback HTTP`)
    }
    return url.href.replace(/\/+$/, '')
  }

  const publicUrl = new URL(endpoint('PADORCA_PUBLIC_URL'))
  const host = env.PADORCA_HOST ?? (publicUrl.hostname === '[::1]' ? '::1' : '127.0.0.1')
  if (publicUrl.protocol === 'http:' && !loopback(host)) {
    throw new Error('Local HTTP must listen on loopback')
  }
  const port = Number(env.PORT ?? (publicUrl.protocol === 'http:' ? publicUrl.port || 80 : 8080))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid PORT')
  }
  const key = required('PADORCA_KEY_SECRET')
  if (!/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error('PADORCA_KEY_SECRET must be 32 hex-encoded bytes')
  }

  return {
    host,
    port,
    publicUrl,
    github: readGitHubConfig(env),
    hostBinding: readHostBinding(publicUrl.origin, env.PADORCA_HOST_BINDING),
    issuer: endpoint('PADORCA_CLERK_OAUTH_ISSUER', true),
    clientId: required('PADORCA_CLERK_OAUTH_CLIENT_ID'),
    clientSecret: required('PADORCA_CLERK_OAUTH_CLIENT_SECRET'),
    cloud: endpoint('PADORCA_CLOUD_API_URL', true),
    consoleOrigin: endpoint('PADORCA_CONSOLE_URL'),
    paddock: endpoint('PADORCA_PADDOCK_BASE_URL'),
    key: Buffer.from(key, 'hex'),
    dbPath: env.PADORCA_DB_PATH ?? join(homedir(), '.padorca', 'padorca.sqlite')
  }
}

export type Config = ReturnType<typeof readConfig>
