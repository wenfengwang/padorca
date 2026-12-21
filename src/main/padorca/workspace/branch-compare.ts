import { gitChangeListArgs, parseGitChangeList } from '../../../shared/git/diff/git-change-list'
import type {
  GitBranchCompareResult,
  GitBranchCompareSummary
} from '../../../shared/git/diff/git-diff-compare-types'
import { resolveWorktreeAddBaseRef } from '../../../shared/worktree/base-refs/base-ref'
import { FullGitObjectId } from '../../../shared/rpc-contract/source-control/git-core-params'
import { RuntimeError, type RuntimeContext } from '../context'
import type { RegisteredRepo, Workspace } from './catalog'
import { ref, refs } from './repositories'
import { git, parse, stdout } from './sandbox'

async function commit(ctx: RuntimeContext, cwd: string, name: string) {
  const result = await git(ctx, cwd, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])
  if (result.exitCode === 1) {
    return null
  }
  return parse(FullGitObjectId, stdout(result, 'Cannot resolve the Git revision.').trim())
}

export async function mergeBase(ctx: RuntimeContext, cwd: string, base: string, head: string) {
  const result = await git(ctx, cwd, ['merge-base', base, head])
  if (result.exitCode === 1) {
    return null
  }
  return parse(FullGitObjectId, stdout(result, 'Cannot find a common Git ancestor.').trim())
}

export async function branchChanges(ctx: RuntimeContext, cwd: string, from: string, to: string) {
  const [command, ...args] = gitChangeListArgs(from, to)
  const result = await git(ctx, cwd, [command, '--no-ext-diff', '--no-textconv', ...args])
  return parseGitChangeList(stdout(result, 'Cannot read the Git branch changes.'))
}

export async function branchCompare(
  ctx: RuntimeContext,
  { repo, worktree }: { repo: RegisteredRepo; worktree: Workspace },
  baseRef: string
): Promise<GitBranchCompareResult> {
  const summary: GitBranchCompareSummary = {
    baseRef,
    compareRef: worktree.branch.replace(/^refs\/heads\//, '') || 'HEAD',
    baseOid: null,
    headOid: null,
    mergeBase: null,
    changedFiles: 0,
    status: 'loading'
  }
  const unavailable = (
    status: GitBranchCompareSummary['status'],
    errorMessage: string
  ): GitBranchCompareResult => ({ summary: { ...summary, status, errorMessage }, entries: [] })
  const { cwd } = worktree
  const invalidBase = () =>
    unavailable('invalid-base', 'The selected base ref is not available in this repository.')
  if (!ref.safeParse(baseRef).success) {
    return invalidBase()
  }
  const names = new Set(await refs(ctx, repo))
  const base = await resolveWorktreeAddBaseRef(baseRef, async (name) => names.has(name))
  const [baseOid, headOid] = await Promise.all([commit(ctx, cwd, base), commit(ctx, cwd, 'HEAD')])
  summary.baseOid = baseOid
  summary.headOid = headOid
  if (!headOid) {
    return unavailable('unborn-head', 'The current branch has no commits yet.')
  }
  if (!baseOid) {
    return invalidBase()
  }
  const common = await mergeBase(ctx, cwd, baseOid, headOid)
  if (!common) {
    return unavailable(
      'no-merge-base',
      'The current branch and selected base have no common ancestor.'
    )
  }
  summary.mergeBase = common
  if (baseOid === headOid && common === headOid) {
    return {
      summary: { ...summary, status: 'ready', commitsAhead: 0, commitsBehind: 0 },
      entries: []
    }
  }
  const [entries, divergence] = await Promise.all([
    branchChanges(ctx, cwd, common, headOid),
    git(ctx, cwd, ['rev-list', '--left-right', '--count', `${baseOid}...${headOid}`])
  ])
  const counts = stdout(divergence, 'Cannot count branch commits.').trim().split(/\s+/).map(Number)
  if (counts.length !== 2 || !counts.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new RuntimeError('command_failed', 'Invalid branch commit counts.')
  }
  return {
    summary: {
      ...summary,
      status: 'ready',
      changedFiles: entries.length,
      commitsAhead: counts[1],
      commitsBehind: counts[0]
    },
    entries
  }
}
