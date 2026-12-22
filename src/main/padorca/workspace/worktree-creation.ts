import { randomUUID } from 'node:crypto'
import { registeredWorktrees } from './worktree-registration'
import { posix } from 'node:path'
import { z } from 'zod'
import { isSafeGitRefName } from '../../../shared/git/status/git-status-upstream-ref'
import { FullGitObjectId } from '../../../shared/rpc-contract/source-control/git-core-params'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { resolveWorktreeAddBaseRef } from '../../../shared/worktree/base-refs/base-ref'
import { composeWorktreeId } from '../../../shared/worktree/id'
import {
  BRANCH_REF_SNAPSHOT_ARGS,
  parseBranchRef,
  projectBranchRefs,
  resolveLocalBranchName
} from '../../git/refs/snapshot/branch-ref-snapshot-data'
import { sanitizeWorktreeBranchName } from '../../ipc/worktrees/paths/worktree-name-sanitization'
import {
  getWorktreeCreateCandidate,
  WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS
} from '../../workspaces/creation/worktree-create-candidates'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { checkouts, getRepo, metadata, saveMetadata, type RegisteredRepo } from './catalog'
import { git, invalid, params, parse, stdout, unsupported } from './sandbox'
import { noManagedTerminal } from './terminals'

export const ref = lazyZodSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .refine((name) => !name.startsWith('-') && isSafeGitRefName(`refs/heads/${name}`))
)

async function snapshot(ctx: RuntimeContext, repo: RegisteredRepo) {
  if (repo.kind !== 'git') {
    unsupported('This folder is not a Git repository.')
  }
  const branches = stdout(
    await git(ctx, repo.cwd, BRANCH_REF_SNAPSHOT_ARGS),
    'Cannot read Git refs.'
  )
    .split('\n')
    .map(parseBranchRef)
    .filter((entry) => entry !== null)
  const remotes = branches.some(({ refName }) => refName.startsWith('refs/remotes/'))
    ? stdout(await git(ctx, repo.cwd, ['remote']), 'Cannot list Git remotes.')
        .split('\n')
        .filter(Boolean)
    : []
  return { branches, remotes }
}

export async function refs(ctx: RuntimeContext, repo: RegisteredRepo) {
  return (await snapshot(ctx, repo)).branches.map(({ refName }) => refName)
}

export const searchRefs: RuntimeCall = async (ctx, value) => {
  const p = params(ctx, value)
  const repo = await getRepo(ctx, p.repo)
  const query = parse(z.string().max(256), p.query ?? '')
  const limit = parse(z.int().positive().max(10000), p.limit ?? 100)
  const { branches, remotes } = await snapshot(ctx, repo)
  const matches = projectBranchRefs(branches, remotes, query, limit + 1, p.namespace === 'remote')
  const refDetails = matches.slice(0, limit)
  return {
    refs: refDetails.map((entry) => entry.refName),
    refDetails,
    ...(p.namespace === 'remote' ? { namespace: 'remote' } : {}),
    truncated: matches.length > limit
  }
}

function refuseStartup(p: Record<string, unknown>) {
  if (
    Object.keys(p).some((key) => key.startsWith('startup') && p[key] != null) ||
    p.agent ||
    p.command ||
    p.launchAgent ||
    p.launchConfig
  ) {
    noManagedTerminal()
  }
  if (
    p.sparseCheckout ||
    p.pushTarget ||
    p.selectedGitMemberIds ||
    p.memberBaseBranches ||
    p.runHooks ||
    p.setupDecision === 'run' ||
    p.parentWorkspace ||
    p.parentWorktree ||
    p.crossStoreParent ||
    p.clientMutationReplayOnly
  ) {
    unsupported('This worktree creation option is not supported.')
  }
}

function branchSeed(p: Record<string, unknown>) {
  if (p.branchNameOverride !== undefined) {
    return parse(ref, p.branchNameOverride)
  }
  if (p.branchIntent === 'open-existing-v2') {
    invalid('Reuse branch requires an explicit branch selection.')
  }
  if (p.branchIntent === 'open-existing') {
    return parse(ref, p.name ?? p.baseBranch)
  }
  const name = parse(
    z.string().trim().min(1).max(256),
    p.name ?? `workspace-${randomUUID().slice(0, 8)}`
  )
  if (p.branchIntent === 'create-exact') {
    return parse(ref, name)
  }
  try {
    return parse(ref, sanitizeWorktreeBranchName(name, 'linux'))
  } catch {
    invalid('Invalid worktree name.')
  }
}

async function creationPlan(ctx: RuntimeContext, repo: RegisteredRepo, p: Record<string, unknown>) {
  const intent = parse(
    z.enum(['open-existing', 'open-existing-v2', 'create-new', 'create-exact']).optional(),
    p.branchIntent
  )
  const seed = branchSeed(p)
  const base = parse(ref, p.baseBranch || 'HEAD')
  const { branches, remotes } = await snapshot(ctx, repo)
  const byName = new Map(branches.map((entry) => [entry.refName, entry]))
  const start = await resolveWorktreeAddBaseRef(base, async (name) => byName.has(name))
  const selected = byName.get(start)
  const local = byName.get(`refs/heads/${seed}`)
  const remoteNames = new Set(remotes)
  const remoteBranch =
    selected &&
    start.startsWith('refs/remotes/') &&
    !selected.symref &&
    resolveLocalBranchName(start, selected.label, remoteNames) === seed
  const explicit = intent === 'open-existing-v2'
  if (explicit && !local && !remoteBranch) {
    invalid('Branch not found. Select the branch again or turn off Reuse branch.')
  }
  const oid = parse(
    FullGitObjectId,
    (explicit && local ? local.oid : selected?.oid) ??
      stdout(
        await git(ctx, repo.cwd, ['rev-parse', '--verify', `${start}^{commit}`]),
        'Git could not resolve a starting commit.'
      ).trim()
  )
  if (local && (explicit || ((!intent || intent === 'open-existing') && local.oid === oid))) {
    const busy = (await registeredWorktrees(ctx, repo)).some(
      ({ branch }) => branch === local.refName
    )
    if (!busy && !local.symref) {
      return { branch: seed, base, checkout: seed, options: [] }
    }
    if (explicit) {
      invalid('This branch is already checked out. Open that workspace or turn off Reuse branch.')
    }
  }
  if (remoteBranch && !local && (explicit || intent === 'open-existing')) {
    return { branch: seed, base, checkout: start, options: ['--track', '-b', seed] }
  }
  const taken = new Set(
    branches.map(({ refName, label }) => resolveLocalBranchName(refName, label, remoteNames))
  )
  for (let suffix = 1; suffix <= WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS; suffix++) {
    const branch = getWorktreeCreateCandidate(seed, suffix)
    if (!taken.has(branch)) {
      return { branch, base, checkout: oid, options: ['-b', branch] }
    }
    if (intent === 'create-exact') {
      invalid('This branch already exists. Choose a different name.')
    }
  }
  invalid('Choose a different branch name.')
}

export const createWorktree: RuntimeCall = async (ctx, value) => {
  const p = params(ctx, value)
  refuseStartup(p)
  const repo = await getRepo(ctx, p.repo)
  const updates = parse(metadata, p)
  const { branch, base, checkout, options } = await creationPlan(ctx, repo, p)
  const baseRef = parse(ref, p.compareBaseRef ?? base)
  stdout(
    await git(ctx, repo.cwd, ['check-ref-format', '--branch', branch]),
    'Invalid Git branch name.'
  )
  const slug = Array.from(branch.replaceAll('/', '-')).slice(0, 48).join('')
  const path = posix.join(repo.root, `padorca-${slug}-${randomUUID().slice(0, 8)}`)
  stdout(
    await git(ctx, repo.cwd, ['worktree', 'add', ...options, '--', path, checkout]),
    'Could not create the Git worktree. Check the branch and working directory.'
  )
  const [worktree] = await checkouts(ctx, repo, composeWorktreeId(repo.id, path))
  if (!worktree || worktree.branch !== `refs/heads/${branch}`) {
    throw new RuntimeError('command_failed', 'Git did not register the expected worktree.')
  }
  const createdAt = Date.now()
  const saved = { ...updates, baseRef, createdAt, lastActivityAt: createdAt }
  saveMetadata(ctx, worktree.id, saved)
  publishClientEvent(ctx, { type: 'worktreesChanged', repoId: repo.id })
  publishTabsChanged(ctx)
  return { worktree: { ...worktree, ...saved }, lineage: null, warnings: [] }
}
