import type { ExecRequest } from '@paddockai/server'
import { RuntimeError, type RuntimeContext } from '../context'
import type { RegisteredRepo } from './catalog'
import { invalid, relativePath, run, scope, stdout, unsupported } from './sandbox'

export async function verifyGitMetadata(ctx: RuntimeContext, repo: RegisteredRepo) {
  const paths = ['.git/config', '.git/index', '.git/objects', '.git/refs', '.git/HEAD']
  const resolved = stdout(
    await run(ctx, repo.cwd, ['realpath', '-m', '--', ...paths]),
    'Cannot verify the Git directory.'
  )
  if (resolved !== paths.map((path) => `${repo.path}/${path}\n`).join('')) {
    invalid('Git metadata symlinks are not supported.')
  }
}

export function githubRemote(url: string) {
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,104})\/?$/i.exec(
    url
  )
  const name = match?.[2].replace(/\.git$/i, '')
  if (!match || !name || name.length > 100 || name === '.' || name === '..') {
    invalid('Use a GitHub HTTPS repository URL without credentials, query parameters or fragments.')
  }
  return { url: `https://github.com/${match[1]}/${name}.git`, name, owner: match[1] }
}

export function gitRequest(cwd: string, args: string[], stdin?: string): ExecRequest {
  const network = ['clone', 'fetch', 'push'].includes(args[0])
  return {
    cwd: relativePath(cwd, true),
    command: [
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'credential.helper=',
      '-c',
      'http.followRedirects=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'gc.auto=0',
      '-c',
      'user.useConfigOnly=true',
      ...args
    ],
    timeoutSeconds: network ? 540 : 30,
    ...(stdin !== undefined ? { stdin } : {}),
    env: {
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/bin/false',
      GIT_NO_LAZY_FETCH: '1',
      GIT_LITERAL_PATHSPECS: '1',
      GIT_ALLOW_PROTOCOL: network ? 'https' : '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '0',
      HOME: '/dev/null',
      XDG_CONFIG_HOME: '/dev/null'
    }
  }
}

export async function runGit(ctx: RuntimeContext, cwd: string, args: string[], stdin?: string) {
  scope(ctx)
  const result = await ctx.agent.exec.run(gitRequest(cwd, args, stdin), { signal: ctx.signal })
  if (result.truncated || result.signal || result.exitCode == null) {
    throw new RuntimeError(
      'command_failed',
      'Git did not return a complete result. Refresh before trying again.'
    )
  }
  return result
}

// Local config still applies with global/system config disabled. Only admit passive settings and ordinary tracking refs.
export async function checkoutConfig(ctx: RuntimeContext, cwd: string) {
  const rows = stdout(
    await runGit(ctx, cwd, ['config', '--local', '--no-includes', '--null', '--list']),
    'Cannot inspect the Git configuration.'
  )
  const config = new Map<string, string>()
  for (const row of rows.split('\0')) {
    if (!row) {
      continue
    }
    const split = row.indexOf('\n')
    const key = split === -1 ? row : row.slice(0, split)
    const value = split === -1 ? '' : row.slice(split + 1)
    if (
      /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|hookspath|fsmonitor|autocrlf|symlinks)|(?:user|author|committer)\.(?:name|email)|extensions\.objectformat|init\.defaultbranch|pull\.(?:ff|rebase)|push\.default|branch\..+\.(?:rebase|description))$/.test(
        key
      )
    ) {
      continue
    }
    const fetch = /^remote\.(.+)\.fetch$/.exec(key)
    if (fetch && value === `+refs/heads/*:refs/remotes/${fetch[1]}/*`) {
      continue
    }
    if (!/^(?:remote\..+\.url|branch\..+\.(?:remote|merge))$/.test(key) || config.has(key)) {
      unsupported(
        'This checkout has Git settings that cannot be used safely. Use the host terminal.'
      )
    }
    config.set(key, value)
  }
  return config
}
