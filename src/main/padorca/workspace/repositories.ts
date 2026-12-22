import { posix } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { projectHostSetupProjectionFromRepos } from '../../../shared/project/host-setup/project-host-setup-projection'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import {
  checkouts,
  getRepo,
  listRepos,
  metadata,
  publicRepo,
  register,
  resolveRepositoryCheckout,
  saveMetadata
} from './catalog'
import { assertOrdinaryWorkspace } from './folder-workspaces'
import { catalog, historyFolders, lookupWorkspace } from './session-folders'
import { setRootUsage } from './root-usage'
import { createWorktree, searchRefs } from './worktree-creation'
import { previewNestedRemoval, removeWorktree } from './worktree-removal'
import {
  directoryInput,
  git,
  invalid,
  params,
  parse,
  relativePath,
  run,
  sandboxRoot,
  scan,
  selector,
  stdout,
  verifyPaths
} from './sandbox'

const kind = lazyZodSchema(() => z.enum(['git', 'folder']).optional())
const name = lazyZodSchema(() => z.string().trim().min(1).max(256))
export { ref, refs } from './worktree-creation'

async function gitAvailable(ctx: RuntimeContext): Promise<boolean> {
  try {
    return (await git(ctx, '.', ['--version'])).exitCode === 0
  } catch (error) {
    if (
      error instanceof Error &&
      'status' in error &&
      error.status === 404 &&
      'code' in error &&
      error.code === 'command_not_found'
    ) {
      return false
    }
    throw error
  }
}

async function addRepo(ctx: RuntimeContext, value: unknown, create: boolean) {
  const p = params(ctx, value)
  const requestedKind = parse(kind, p.kind)
  const root = await sandboxRoot(ctx)
  let cwd = directoryInput(root, parse(selector, create ? p.parentPath : p.path))
  const displayName = parse(name.optional(), p.displayName)
  if (create) {
    const folder = relativePath(parse(name, p.name))
    if (folder.includes('/')) {
      invalid('Expected a single folder name.')
    }
    await verifyPaths(ctx, root, [cwd])
    cwd = posix.join(cwd, folder)
    assertOrdinaryWorkspace(ctx, cwd)
    stdout(await run(ctx, '.', ['mkdir', '--', cwd]), 'Cannot create the project directory.')
    if (requestedKind !== 'folder') {
      await verifyPaths(ctx, root, [cwd])
      stdout(await git(ctx, cwd, ['init']), 'Created the folder but Git initialization failed.')
    }
  }
  const repo = await register(ctx, root, cwd, requestedKind, displayName)
  if (cwd === '.') {
    setRootUsage(ctx, 'explicit')
  }
  publishClientEvent(ctx, { type: 'reposChanged' })
  publishTabsChanged(ctx)
  return { repo: publicRepo(repo) }
}

export const repositoryCalls: Record<string, RuntimeCall> = {
  'preflight.check': async (ctx) => ({
    git: { installed: await gitAvailable(ctx) },
    gh: { installed: false, authenticated: false }
  }),
  'repo.gitAvailable': async (ctx) => ({ available: await gitAvailable(ctx) }),
  'repo.defaultCreateParent': async (ctx) => ({ parentPath: await sandboxRoot(ctx) }),
  'repo.list': async (ctx) => ({ repos: await catalog(ctx), repoIconIds: {} }),
  'project.list': async (ctx) => ({
    projects: projectHostSetupProjectionFromRepos(await catalog(ctx)).projects
  }),
  'projectHostSetup.list': async (ctx) => ({
    setups: projectHostSetupProjectionFromRepos(await catalog(ctx)).setups
  }),
  'repo.show': async (ctx, p) => ({ repo: publicRepo(await getRepo(ctx, params(ctx, p).repo)) }),
  'repo.add': (ctx, p) => addRepo(ctx, p, false),
  'repo.create': (ctx, p) => addRepo(ctx, p, true),
  'repo.searchRefs': searchRefs,
  'repo.baseRefDefault': async (ctx, p) => {
    const repo = await getRepo(ctx, params(ctx, p).repo)
    if (repo.kind === 'folder') {
      return { defaultBaseRef: null, remoteCount: 0 }
    }
    const [main] = await checkouts(ctx, repo)
    const remotes = stdout(await git(ctx, repo.cwd, ['remote']), 'Cannot count Git remotes.')
    return {
      defaultBaseRef: main.branch.replace(/^refs\/heads\//, '') || null,
      remoteCount: remotes.split('\n').filter(Boolean).length
    }
  },
  'worktree.list': async (ctx, value) => {
    const p = params(ctx, value)
    const id = p.repo ? parse(selector, p.repo).replace(/^id:/, '') : undefined
    const historical = historyFolders(ctx).map(({ worktree }) => worktree)
    const rows = !id
      ? [...(await scan(await listRepos(ctx), (repo) => checkouts(ctx, repo))), ...historical]
      : id.startsWith('history-')
        ? historical.filter((worktree) => worktree.repoId === id)
        : await checkouts(ctx, await getRepo(ctx, id))
    const limit = parse(z.int().positive(), p.limit ?? 10000)
    return {
      worktrees: rows.slice(0, limit),
      totalCount: rows.length,
      truncated: rows.length > limit
    }
  },
  'worktree.detectedList': async (ctx, p) => {
    const id = parse(selector, params(ctx, p).repo).replace(/^id:/, '')
    if (id.startsWith('history-')) {
      const folder = historyFolders(ctx).find((item) => item.repo.id === id)
      if (!folder) {
        throw new RuntimeError('not_found', 'Session folder not found.')
      }
      return {
        repoId: id,
        repoKind: 'folder',
        source: 'session-fallback',
        authoritative: false,
        worktrees: [
          {
            ...folder.worktree,
            ownership: 'unknown-legacy',
            selectedCheckout: false,
            visible: true
          }
        ]
      }
    }
    const repo = await getRepo(ctx, id)
    const rows = await checkouts(ctx, repo)
    return {
      repoId: repo.id,
      repoKind: repo.kind,
      authoritative: true,
      source: repo.kind === 'git' ? 'git' : 'metadata-fallback',
      worktrees: rows.map((item) => ({
        ...item,
        ownership: item.createdAt || repo.kind === 'folder' ? 'orca-managed' : 'external',
        selectedCheckout: item.isMainWorktree,
        visible: true
      }))
    }
  },
  'worktree.show': async (ctx, p) => ({
    worktree: await lookupWorkspace(ctx, parse(selector, params(ctx, p).worktree))
  }),
  'worktree.create': createWorktree,
  'worktree.previewNestedRemoval': previewNestedRemoval,
  'worktree.rm': removeWorktree,
  'worktree.lineageList': async () => ({
    lineage: {},
    workspaceLineage: {},
    crossStoreLineage: {}
  }),
  'worktree.set': async (ctx, value) => {
    const { worktree: target, acknowledgeAttention: _attention, ...input } = params(ctx, value)
    const updates = parse(metadata.strict(), input)
    const { worktree } = await resolveRepositoryCheckout(ctx, target)
    saveMetadata(ctx, worktree.id, updates)
    publishClientEvent(ctx, { type: 'worktreesChanged', repoId: worktree.repoId })
    return { worktree: { ...worktree, ...updates } }
  },
  'worktree.activate': async (ctx, p) => {
    const worktree = await lookupWorkspace(ctx, parse(selector, params(ctx, p).worktree))
    if (!worktree.unavailable) {
      saveMetadata(ctx, worktree.id, { isUnread: false, lastActivityAt: Date.now() })
    }
    return {
      worktreeId: worktree.id,
      repoId: worktree.repoId,
      activated: true,
      sleepingAgentWake: 'unsupported-headless'
    }
  }
}
