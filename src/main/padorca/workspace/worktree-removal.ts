import { checkoutMarker, registeredWorktrees } from './worktree-registration'
import { posix } from 'node:path'
import {
  WorktreePreviewNestedRemoval,
  WorktreeRemove
} from '../../../shared/rpc-contract/workspaces/worktree-params'
import type { RuntimeWorktreeRemoveResult } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import { composeWorktreeId, splitWorktreeId } from '../../../shared/worktree/id'
import {
  NESTED_WORKTREE_REMOVAL_PREFIX,
  type NestedWorktreeRemovalApproval
} from '../../../shared/worktree/removal/nested-removal'
import type { GitWorktreeInfo } from '../../../shared/worktree/types'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeContext } from '../context'
import { belongs, nativeAgent } from '../sessions/access'
import { getRepo, verifiedCheckout, type RegisteredRepo } from './catalog'
import {
  git,
  inside,
  invalid,
  params,
  parse,
  scope,
  selector,
  stdout,
  unsupported
} from './sandbox'
import { historyWorkspace } from './session-folders'

function refuse(message: string): never {
  throw new RuntimeError('conflict', message)
}

function contains(path: string, child: string) {
  return child === path || child.startsWith(`${path}/`)
}

async function removalPlan(ctx: RuntimeContext, target: string) {
  const id = splitWorktreeId(parse(selector, target).replace(/^id:/, ''))
  if (!id) {
    invalid('Expected a registered worktree id.')
  }
  const repo = await getRepo(ctx, id.repoId)
  const path = id.worktreePath
  if (repo.kind !== 'git' || path === repo.root || contains(path, repo.path)) {
    invalid('Cannot remove the main checkout or a folder workspace.')
  }
  const plan = (await registeredWorktrees(ctx, repo))
    .filter((item) => contains(path, item.path))
    .sort((a, b) => b.path.length - a.path.length)
  if (plan.at(-1)?.path !== path || new Set(plan.map((item) => item.path)).size !== plan.length) {
    throw new RuntimeError('not_found', 'Git worktree not found.')
  }
  for (const item of plan) {
    if (item.isBare || item.isMainWorktree || item.prunable || item.locked) {
      refuse('Cannot delete a protected, missing or locked worktree.')
    }
    if (!item.branch.startsWith('refs/heads/') || !item.head || /^0+$/.test(item.head)) {
      refuse('Check out a local branch with a commit before deleting this worktree.')
    }
    await verifiedCheckout(ctx, repo, item)
  }
  return { repo, path, plan }
}

function assertReviewed(plan: GitWorktreeInfo[], approved: NestedWorktreeRemovalApproval[]) {
  const byPath = new Map(approved.map((item) => [item.path, item]))
  if (
    plan.length !== approved.length ||
    plan.some(({ path, head, branch }) => {
      const entry = byPath.get(path)
      return !entry || head !== entry.head || branch !== entry.branch
    })
  ) {
    refuse('The worktrees or their branches changed. Review them again before deleting.')
  }
}

async function assertIdle(ctx: RuntimeContext, root: string, path: string) {
  const [sessions, terminals] = await Promise.all([
    ctx.agent.sessions.list({ limit: 200 }, { signal: ctx.signal }).all(),
    ctx.agent.terminals.list({ signal: ctx.signal })
  ])
  const usesTree = (cwd: string | null) => contains(path, posix.resolve(root, cwd || '.'))
  if (terminals.some((terminal) => terminal.state !== 'exited' && usesTree(terminal.cwd))) {
    refuse('Close the terminals using this worktree before deleting it.')
  }
  // A hidden chat, another client or a background task may still be using the directory.
  const affected = sessions.filter(
    (session) => session.agentId === ctx.agentId && !session.deleted && usesTree(session.cwd)
  )
  for (const { summary } of affected) {
    if (
      summary.running !== false ||
      summary.queued !== 0 ||
      summary.pendingQuestions?.length !== 0
    ) {
      refuse('Finish the running, queued or waiting work in this worktree before deleting it.')
    }
    for (const kind of ['threads', 'tasks'] as const) {
      const running = summary.background?.[kind] ?? summary.children?.[kind]
      if (!running || running.some(({ count }) => count !== 0)) {
        refuse('Cannot verify that all background work in this worktree has stopped.')
      }
    }
  }
  return affected
}

async function assertClean(
  ctx: RuntimeContext,
  repo: RegisteredRepo,
  path: string,
  plan: GitWorktreeInfo[]
) {
  const result = await git(ctx, inside(repo.root, path), [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignored',
    '--ignore-submodules=none'
  ])
  const entries = stdout(result, 'Cannot verify that the worktree is clean.').split('\0')
  const nested = new Set(
    plan
      .filter((item) => item.path.startsWith(`${path}/`))
      .map((item) => `${posix.relative(path, item.path)}/`)
  )
  if (
    result.stderr ||
    entries.some((entry) => entry && !(/^(?:\?\?|!!) /.test(entry) && nested.has(entry.slice(3))))
  ) {
    refuse(
      'Commit or move local changes, untracked files and ignored files before deleting this worktree.'
    )
  }
}

export async function previewNestedRemoval(ctx: RuntimeContext, value: unknown) {
  const p = parse(WorktreePreviewNestedRemoval, params(ctx, value))
  return (await removalPlan(ctx, p.worktree)).plan
}

export async function removeWorktree(
  ctx: RuntimeContext,
  value: unknown
): Promise<RuntimeWorktreeRemoveResult> {
  const p = parse(WorktreeRemove, params(ctx, value))
  if (p.deleteBranch || p.destroyHost || p.requireMissingCheckout || p.replyBeforeCallerStop) {
    unsupported('Only removing a checked-out worktree and keeping its branch is supported.')
  }
  const { repo, path, plan } = await removalPlan(ctx, p.worktree)
  if (p.approvedNestedWorktrees) {
    assertReviewed(plan, p.approvedNestedWorktrees)
  } else if (plan.length > 1) {
    refuse(`${NESTED_WORKTREE_REMOVAL_PREFIX} ${plan[0].path}`)
  }
  // The original confirmation sends force:true. It never grants Git --force or permission to stop work.
  if (!p.force) {
    refuse('Confirm worktree deletion before continuing.')
  }
  const markers = new Map<string, string>()
  for (const item of plan) {
    markers.set(item.path, await checkoutMarker(ctx, repo, item.path))
    await assertClean(ctx, repo, item.path, plan)
  }
  const owner = scope(ctx)
  const retire = ctx.db.prepare(`INSERT OR IGNORE INTO padorca_removed_worktree_sessions
    (projectId, agentId, sessionId, cwd) VALUES (?,?,?,?)`)
  const histories = new Set<string>()
  let removed = 0
  try {
    for (const item of plan) {
      const current = await removalPlan(ctx, p.worktree)
      assertReviewed(current.plan, plan.slice(removed))
      const cwd = inside(repo.root, item.path)
      if ((await checkoutMarker(ctx, repo, item.path)) !== markers.get(item.path)) {
        refuse('The checkout changed. Review it again before deleting.')
      }
      const sessions = await assertIdle(ctx, repo.root, path)
      await assertClean(ctx, repo, item.path, [])
      stdout(
        await git(ctx, repo.cwd, ['worktree', 'remove', '--', item.path]),
        'Git refused to remove this worktree.'
      )
      removed++
      ctx.db
        .prepare('DELETE FROM padorca_worktree_metadata WHERE scope=? AND id=?')
        .run(owner, composeWorktreeId(repo.id, item.path))
      for (const session of sessions) {
        if (!session.cwd || !contains(cwd, session.cwd)) {
          continue
        }
        retire.run(ctx.projectId, ctx.agentId, session.id, session.cwd)
        if (belongs(ctx, session) && nativeAgent(session.harness, ctx.clientCapabilities)) {
          histories.add(session.cwd)
        }
      }
    }
  } finally {
    if (removed) {
      for (const cwd of histories) {
        historyWorkspace(ctx, repo.root, cwd)
      }
      publishClientEvent(ctx, { type: 'worktreesChanged', repoId: repo.id })
      publishTabsChanged(ctx)
    }
  }
  return { removed: true, branchDeleted: false, branchDeleteOutcome: 'skipped' }
}
