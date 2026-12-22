import { z } from 'zod'
import { decodeGitCQuotedPath } from '../../../shared/git/paths/git-cquoted-path'
import {
  GIT_CHECK_IGNORE_RPC_PATH_LIMIT,
  GIT_CHECK_IGNORE_STDIN_ARGS,
  encodeGitCheckIgnorePaths,
  parseGitCheckIgnorePaths,
  splitGitCheckIgnorePathsByStdinBytes
} from '../../../shared/git/paths/git-check-ignore-stdio'
import { StatusPorcelainParser } from '../../../shared/git/status/git-status-porcelain-parser'
import type {
  GitConflictKind,
  GitStatusEntry,
  GitStatusResult
} from '../../../shared/git/status/git-status-types'
import {
  GitDiff,
  GitBranchCompare,
  GitBranchDiff,
  GitCommit,
  GitPush,
  GitTargetedRemote
} from '../../../shared/rpc-contract/source-control/git-params'
import { publishClientEvent } from '../bootstrap/tab-changes'
import { cloneCalls } from './git-clone'
import { checkoutConfig, runGit, verifyGitMetadata } from './git-command'
import { changeIndex, commit, syncRemote, type IndexAction, type RemoteAction } from './git-writes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { branchChanges, branchCompare, mergeBase } from './branch-compare'
import { resolveRepositoryCheckout } from './catalog'
import { diffContent } from './diff-content'
import { readBytes } from './files'
import { refs } from './repositories'
import {
  fileTarget,
  git,
  invalid,
  params,
  parse,
  relativePath,
  selector,
  stdout,
  unsupported
} from './sandbox'

const conflicts: Record<string, GitConflictKind> = {
  UU: 'both_modified',
  AA: 'both_added',
  DD: 'both_deleted',
  AU: 'added_by_us',
  UA: 'added_by_them',
  DU: 'deleted_by_us',
  UD: 'deleted_by_them'
}

async function checkout(ctx: RuntimeContext, worktree: unknown) {
  const entry = await resolveRepositoryCheckout(ctx, worktree)
  if (entry.repo.kind !== 'git') {
    unsupported('This folder is not a Git checkout.')
  }
  return entry
}

async function status(
  ctx: RuntimeContext,
  cwd: string,
  includeIgnored = false,
  checked = false
): Promise<GitStatusResult> {
  if (!checked) {
    await checkoutConfig(ctx, cwd)
  }
  const args = ['status', '--porcelain=v2', '--branch', '--untracked-files=all']
  if (includeIgnored) {
    args.push('--ignored')
  }
  const parser = new StatusPorcelainParser()
  parser.update(stdout(await runGit(ctx, cwd, args), 'Cannot read Git status.'), 0)
  parser.finish()
  const entries: GitStatusEntry[] = parser.statusRecords.map((item) => {
    if (item.type === 'entry') {
      return item.entry
    }
    const fields = item.line.split(' ')
    const conflictKind = conflicts[fields[1]]
    if (!conflictKind) {
      unsupported('Unknown Git conflict state.')
    }
    return {
      path: decodeGitCQuotedPath(fields.slice(10).join(' ')),
      area: 'unstaged',
      status: fields[6] === '000000' ? 'deleted' : 'modified',
      conflictKind,
      conflictStatus: 'unresolved'
    }
  })
  const { branch, head, upstreamName, upstreamAheadBehind } = parser.branch
  const upstreamStatus =
    upstreamName && upstreamAheadBehind
      ? { hasUpstream: true, upstreamName, ...upstreamAheadBehind }
      : upstreamName
        ? undefined
        : { hasUpstream: false, ahead: 0, behind: 0 }
  return {
    entries,
    branch,
    head,
    upstreamStatus,
    conflictOperation: 'unknown',
    ...(includeIgnored ? { ignoredPaths: parser.ignoredPaths } : {})
  }
}

async function blob(ctx: RuntimeContext, cwd: string, revision: string, path: string) {
  if (path.includes(':')) {
    invalid('Unsupported Git object path.')
  }
  const result = await git(ctx, cwd, ['show', `${revision}:${path}`])
  return stdout(result, 'Cannot read the Git version of this file.')
}

const diff: RuntimeCall = async (ctx, value) => {
  const p = parse(GitDiff, params(ctx, value))
  const path = relativePath(p.filePath)
  const staged = p.staged
  const oldPath = relativePath(p.oldPath ?? path)
  const {
    repo,
    worktree: { cwd }
  } = await checkout(ctx, p.worktree)
  const { entries } = await status(ctx, cwd)
  const matching = entries.filter((item) => item.path === path)
  if (matching.some((item) => item.conflictKind || item.submodule)) {
    unsupported('This Git diff is not supported.')
  }
  const index = matching.find((item) => item.area === 'staged')
  const unstaged = matching.find((item) => item.area !== 'staged')
  const head = staged || p.compareAgainstHead === true
  const before = head ? (index?.oldPath ?? oldPath) : path
  const added = head
    ? index?.status === 'added' || (!index && unstaged?.area === 'untracked')
    : unstaged?.area === 'untracked'
  const originalContent = added ? '' : await blob(ctx, cwd, head ? 'HEAD' : '', before)
  const deleted = staged
    ? index?.status === 'deleted'
    : unstaged?.status === 'deleted' || (index?.status === 'deleted' && !unstaged)
  if (deleted) {
    return diffContent(originalContent, '', p.encoding, true)
  }
  if (staged) {
    return diffContent(originalContent, await blob(ctx, cwd, '', path), p.encoding)
  }
  const { location, stat } = await fileTarget(ctx, repo.root, cwd, path)
  if (!stat || stat.isDirectory) {
    throw new RuntimeError('file_changed', 'This file is no longer available.')
  }
  return diffContent(originalContent, await readBytes(ctx, location, stat.size), p.encoding)
}

export { gitStreams } from './git-clone'

const mutating = new Set<string>()

function mutationKey(ctx: RuntimeContext, cwd: string) {
  return JSON.stringify([ctx.projectId, ctx.agentId, cwd])
}

function write(action: IndexAction | RemoteAction | 'commit'): RuntimeCall {
  return async (ctx, value) => {
    const p = params(ctx, value)
    const { repo, worktree } = await checkout(ctx, p.worktree)
    const key = mutationKey(ctx, repo.cwd)
    if (mutating.has(key)) {
      throw new RuntimeError('busy', 'Another Git operation is running in this repository.')
    }
    mutating.add(key)
    try {
      await verifyGitMetadata(ctx, repo)
      const config = await checkoutConfig(ctx, worktree.cwd)
      switch (action) {
        case 'commit':
          return await commit(ctx, worktree.cwd, parse(GitCommit, p).message)
        case 'fetch':
        case 'pull':
        case 'fastForward':
        case 'push':
          return await syncRemote(
            ctx,
            worktree,
            config,
            action,
            action === 'push' ? parse(GitPush, p) : parse(GitTargetedRemote, p)
          )
        case 'stage':
        case 'bulkStage':
        case 'unstage':
        case 'bulkUnstage': {
          const { entries } = await status(ctx, worktree.cwd, false, true)
          return await changeIndex(ctx, worktree, entries, action, p)
        }
      }
    } finally {
      mutating.delete(key)
      publishClientEvent(ctx, { type: 'gitStatusChanged', repoId: repo.id })
      if (action === 'commit' || action === 'pull' || action === 'fastForward') {
        publishClientEvent(ctx, { type: 'worktreesChanged', repoId: repo.id })
      }
    }
  }
}

export const gitCalls: Record<string, RuntimeCall> = {
  ...cloneCalls,
  'git.stage': write('stage'),
  'git.bulkStage': write('bulkStage'),
  'git.unstage': write('unstage'),
  'git.bulkUnstage': write('bulkUnstage'),
  'git.commit': write('commit'),
  'git.push': write('push'),
  'git.pull': write('pull'),
  'git.fetch': write('fetch'),
  'git.fastForward': write('fastForward'),
  'git.mutationInFlight': async (ctx, value) => {
    const { repo } = await checkout(ctx, params(ctx, value).worktree)
    return { inFlight: mutating.has(mutationKey(ctx, repo.cwd)) }
  },
  'git.checkIgnored': async (ctx, value) => {
    const p = params(ctx, value)
    const paths = parse(z.array(selector).max(GIT_CHECK_IGNORE_RPC_PATH_LIMIT), p.paths)
    const requested = new Set(paths.map((path) => relativePath(path)))
    const { worktree } = await checkout(ctx, p.worktree)
    const ignored = new Set<string>()
    for (const chunk of splitGitCheckIgnorePathsByStdinBytes(
      [...requested].map((path) => `./${path}`)
    )) {
      const result = await git(
        ctx,
        worktree.cwd,
        GIT_CHECK_IGNORE_STDIN_ARGS,
        encodeGitCheckIgnorePaths(chunk)
      )
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new RuntimeError('command_failed', 'Cannot check Git ignore rules.')
      }
      for (const raw of parseGitCheckIgnorePaths(result.stdout)) {
        const path = raw.replace(/^\.\//, '')
        if (!requested.has(path)) {
          invalid('Unexpected path in Git ignore results.')
        }
        ignored.add(path)
      }
    }
    return [...ignored]
  },
  'git.status': async (ctx, value) => {
    const p = params(ctx, value)
    const { worktree } = await checkout(ctx, p.worktree)
    return status(ctx, worktree.cwd, p.includeIgnored === true)
  },
  'git.upstreamStatus': async (ctx, p) => {
    const { worktree } = await checkout(ctx, params(ctx, p).worktree)
    const { upstreamStatus } = await status(ctx, worktree.cwd)
    if (!upstreamStatus) {
      throw new RuntimeError('unavailable', 'Cannot verify the upstream branch.')
    }
    return upstreamStatus
  },
  'git.localBranches': async (ctx, p) => {
    const { repo, worktree } = await checkout(ctx, params(ctx, p).worktree)
    const branches = (await refs(ctx, repo))
      .filter((ref) => ref.startsWith('refs/heads/'))
      .map((ref) => ref.slice('refs/heads/'.length))
    return { current: worktree.branch.replace(/^refs\/heads\//, '') || null, branches }
  },
  'git.branchCompare': async (ctx, value) => {
    const p = parse(GitBranchCompare, params(ctx, value))
    return branchCompare(ctx, await checkout(ctx, p.worktree), p.baseRef)
  },
  'git.branchDiff': async (ctx, value) => {
    const p = parse(GitBranchDiff, params(ctx, value))
    const { worktree } = await checkout(ctx, p.worktree)
    const { headOid, mergeBase: base } = p.compare
    const { cwd } = worktree
    if (headOid !== worktree.head || (await mergeBase(ctx, cwd, base, headOid)) !== base) {
      throw new RuntimeError('file_changed', 'The branch comparison is no longer current.')
    }
    const path = relativePath(p.filePath)
    const entry = (await branchChanges(ctx, cwd, base, headOid)).find((item) => item.path === path)
    if (!entry || (p.oldPath && p.oldPath !== entry.oldPath)) {
      invalid('Path is not part of this branch comparison.')
    }
    const [original, modified] = await Promise.all([
      entry.status === 'added' ? '' : blob(ctx, cwd, base, relativePath(entry.oldPath ?? path)),
      entry.status === 'deleted' ? '' : blob(ctx, cwd, headOid, path)
    ])
    return diffContent(original, modified, p.encoding, entry.status === 'deleted')
  },
  'git.diff': diff
}
