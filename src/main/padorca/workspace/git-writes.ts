import { posix } from 'node:path'
import { encodeGitPathspecs } from '../../../shared/git/paths/git-pathspec-stdin'
import {
  GitBulkPaths,
  GitBulkStage,
  GitFilePath
} from '../../../shared/rpc-contract/source-control/git-params'
import type { GitStatusEntry } from '../../../shared/git/status/git-status-types'
import type { GitCommitOutcome } from '../../../shared/host-copy/host-copy'
import { REPO_CREATE_FAILURE_COPY } from '../../../shared/repository/creation/repo-create-failure-copy'
import { FullGitObjectId } from '../../../shared/rpc-contract/source-control/git-core-params'
import type { GitPushTarget } from '../../../shared/worktree/types'
import { RuntimeError, type RuntimeContext } from '../context'
import type { Workspace } from './catalog'
import { githubRemote, runGit } from './git-command'
import { ref } from './repositories'
import { git, invalid, parse, relativePath, run, stdout, unsupported } from './sandbox'

async function checkIndexPaths(
  ctx: RuntimeContext,
  worktree: Workspace,
  paths: string[],
  existing: Set<string>
) {
  for (let i = 0; i < paths.length; i += 128) {
    const batch = paths.slice(i, i + 128)
    const output = stdout(
      await run(ctx, worktree.cwd, ['realpath', '-m', '--', ...batch]),
      'Cannot verify Git paths.'
    )
    if (output !== batch.map((path) => `${posix.join(worktree.path, path)}\n`).join('')) {
      invalid('Workspace symlinks are not supported.')
    }
    const files = batch.filter((path) => existing.has(path))
    if (files.length) {
      const modes = stdout(
        await run(ctx, worktree.cwd, ['stat', '--printf=%f:%h\\n', '--', ...files]),
        'The selected files changed. Refresh and try again.'
      )
        .trim()
        .split('\n')
      if (modes.length !== files.length || modes.some((mode) => !/^8[0-9a-f]{3}:1$/.test(mode))) {
        invalid('Only regular files can be staged.')
      }
    }
  }
}

export type IndexAction = 'stage' | 'bulkStage' | 'unstage' | 'bulkUnstage'

export async function changeIndex(
  ctx: RuntimeContext,
  worktree: Workspace,
  entries: GitStatusEntry[],
  method: IndexAction,
  params: Record<string, unknown>
) {
  const action = method === 'stage' || method === 'bulkStage' ? 'stage' : 'unstage'
  const { filePaths, scope } =
    method === 'bulkStage'
      ? parse(GitBulkStage, params)
      : {
          filePaths:
            method === 'bulkUnstage'
              ? parse(GitBulkPaths, params).filePaths
              : [parse(GitFilePath, params).filePath],
          scope: undefined
        }
  const selected = new Set(filePaths.map((path) => relativePath(path)))
  if (scope && selected.size) {
    invalid('Choose either a staging scope or individual files.')
  }
  const paths = new Set<string>()
  const existing = new Set<string>()
  for (const entry of entries) {
    if (
      (entry.area === 'staged') !== (action === 'unstage') ||
      entry.conflictKind ||
      (scope === 'tracked' && entry.area === 'untracked')
    ) {
      continue
    }
    if (!scope && !selected.has(entry.path)) {
      continue
    }
    if (entry.submodule) {
      unsupported('Submodule changes must be staged from the host terminal.')
    }
    paths.add(relativePath(entry.path))
    if (entry.status === 'renamed' && entry.oldPath) {
      paths.add(relativePath(entry.oldPath))
    }
    if (action === 'stage' && entry.status !== 'deleted') {
      existing.add(entry.path)
    }
  }
  if ([...selected].some((path) => !paths.has(path))) {
    throw new RuntimeError(
      'file_changed',
      'The selected changes are no longer available. Refresh and try again.'
    )
  }
  if (paths.size) {
    await checkIndexPaths(ctx, worktree, [...paths], existing)
    const args =
      action === 'stage'
        ? scope === 'tracked'
          ? ['add', '--update']
          : ['add']
        : ['reset', '--quiet']
    stdout(
      await runGit(
        ctx,
        worktree.cwd,
        [...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
        encodeGitPathspecs([...paths])
      ),
      'Cannot update the Git index. Refresh and check the selected changes.'
    )
  }
  return scope ? { stagedScope: scope } : { ok: true }
}

export async function commit(
  ctx: RuntimeContext,
  cwd: string,
  message: string
): Promise<GitCommitOutcome> {
  if (!message.trim() || message.includes('\0') || Buffer.byteLength(message) > 128 * 1024) {
    invalid('Invalid Git commit message.')
  }
  // Read only the effective identity from the host, not its hooks, filters or credential helpers.
  const identity = await git(ctx, cwd, [
    'config',
    '--null',
    '--get-regexp',
    '^(user|author|committer)\\.(name|email)$'
  ])
  if (identity.exitCode !== 0 && identity.exitCode !== 1) {
    throw new RuntimeError('command_failed', 'Cannot read the Git author configuration.')
  }
  const args: string[] = []
  for (const row of identity.stdout.split('\0')) {
    if (row) {
      const match = /^((?:user|author|committer)\.(?:name|email))\n([^\p{Cc}]{0,512})$/u.exec(row)
      if (!match) {
        invalid('Invalid Git author configuration.')
      }
      args.push('-c', `${match[1]}=${match[2]}`)
    }
  }
  const result = await runGit(ctx, cwd, [...args, 'commit', '--no-gpg-sign', '--file=-'], message)
  if (result.exitCode === 0) {
    return { success: true }
  }
  if (
    /identity unknown|auto-detection is disabled|empty ident name|unable to auto-detect/i.test(
      result.stderr
    )
  ) {
    return { success: false, error: REPO_CREATE_FAILURE_COPY.gitIdentityMissing }
  }
  return {
    success: false,
    error: 'Git could not create a commit. Check staged changes and unresolved conflicts.'
  }
}

export type RemoteAction = 'fetch' | 'push' | 'pull' | 'fastForward'
type RemoteOptions = {
  pushTarget?: GitPushTarget
  publish?: boolean
  forceWithLease?: boolean
  afterFetch?: boolean
}

export async function syncRemote(
  ctx: RuntimeContext,
  worktree: Workspace,
  config: Map<string, string>,
  action: RemoteAction,
  { pushTarget, publish, forceWithLease, afterFetch }: RemoteOptions
) {
  if (forceWithLease) {
    unsupported('Force pushes are not supported.')
  }
  const { cwd } = worktree
  const branch = parse(ref, worktree.branch.replace(/^refs\/heads\//, ''))
  const tracking = config.get(`branch.${branch}.remote`)
  const merge = config.get(`branch.${branch}.merge`)
  const remote = parse(ref, pushTarget?.remoteName ?? tracking ?? 'origin')
  if (
    remote.includes('/') ||
    pushTarget?.remoteCreated ||
    (pushTarget?.localBranchName && pushTarget.localBranchName !== branch)
  ) {
    invalid('Invalid Git push target.')
  }
  const configured = config.get(`remote.${remote}.url`)
  if (!configured) {
    throw new RuntimeError('not_found', 'Configure a GitHub HTTPS remote on the host first.')
  }
  const { url } = githubRemote(configured)
  if (pushTarget?.remoteUrl !== undefined && githubRemote(pushTarget.remoteUrl).url !== url) {
    invalid('The Git remote changed. Refresh before syncing.')
  }
  const local = `refs/heads/${branch}`
  if (action === 'push') {
    if (
      (pushTarget && pushTarget.branchName !== branch) ||
      (!publish && (!tracking || merge !== local || tracking !== remote))
    ) {
      unsupported('Publish the current branch or check its upstream before pushing.')
    }
    stdout(
      await runGit(ctx, cwd, [
        'push',
        '--no-recurse-submodules',
        '--no-follow-tags',
        ...(publish ? ['--set-upstream'] : []),
        '--',
        remote,
        `${local}:${local}`
      ]),
      'Push failed. Check GitHub write access and fetch the latest changes.'
    )
    return { ok: true }
  }
  if (action === 'fetch' || (action === 'pull' && !afterFetch)) {
    stdout(
      await runGit(ctx, cwd, [
        'fetch',
        '--no-recurse-submodules',
        '--no-tags',
        '--prune',
        '--',
        remote,
        `+refs/heads/*:refs/remotes/${remote}/*`
      ]),
      'Fetch failed. Check the repository URL and GitHub access.'
    )
    if (action === 'fetch') {
      return { ok: true }
    }
  }
  if (!pushTarget && (!tracking || !merge?.startsWith('refs/heads/'))) {
    unsupported('The current branch has no upstream to pull from.')
  }
  const upstream = parse(ref, pushTarget?.branchName ?? merge?.slice('refs/heads/'.length))
  const tip = stdout(
    await runGit(ctx, cwd, [
      'rev-parse',
      '--verify',
      `refs/remotes/${remote}/${upstream}^{commit}`
    ]),
    'The upstream branch is not available.'
  ).trim()
  stdout(
    await runGit(ctx, cwd, [
      'merge',
      '--ff-only',
      '--no-edit',
      '--no-overwrite-ignore',
      parse(FullGitObjectId, tip)
    ]),
    'Cannot fast-forward. Check local changes and branch divergence in the host terminal.'
  )
  return {}
}
