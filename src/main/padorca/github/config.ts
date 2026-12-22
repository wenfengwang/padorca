import { createPrivateKey } from 'node:crypto'

export function readGitHubConfig(env: NodeJS.ProcessEnv) {
  const appId = Number(env.PADORCA_GITHUB_APP_ID)
  const slug = env.PADORCA_GITHUB_APP_SLUG?.trim()
  const clientId = env.PADORCA_GITHUB_CLIENT_ID?.trim()
  const clientSecret = env.PADORCA_GITHUB_CLIENT_SECRET?.trim()
  const pem = env.PADORCA_GITHUB_PRIVATE_KEY?.trim()
  if (!env.PADORCA_GITHUB_APP_ID?.trim() && !slug && !clientId && !clientSecret && !pem) {
    return undefined
  }
  if (!appId || !slug || !clientId || !clientSecret || !pem) {
    throw new Error('Incomplete Padorca GitHub App configuration.')
  }
  try {
    const key = createPrivateKey(pem.replaceAll('\\n', '\n'))
    if (
      Number.isSafeInteger(appId) &&
      appId > 0 &&
      /^[\w-]+$/.test(slug) &&
      /^[\w.-]+$/.test(clientId) &&
      key.asymmetricKeyType === 'rsa'
    ) {
      return { appId, slug, clientId, clientSecret, key }
    }
  } catch {
    // Never include private key material or OpenSSL diagnostics in the startup error.
  }
  throw new Error('Invalid Padorca GitHub App configuration.')
}

export type GitHubConfig = NonNullable<ReturnType<typeof readGitHubConfig>>
