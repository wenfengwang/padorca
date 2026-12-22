import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { composeWorktreeId } from '../../../shared/worktree/id'
import { publishClientEvent } from '../bootstrap/tab-changes'
import { botHomeAccess, listSessionFolders, sessionFolderAt } from './folder-workspaces'
import { setRootUsage } from './root-usage'
import { RuntimeError, type RuntimeContext } from '../context'
import {
  checkouts,
  listRepos,
  publicRepo,
  register,
  repoFromRow,
  resolveCheckout,
  workspace,
  type Workspace
} from './catalog'
import { parse, relativePath, sandboxRoot, scan, scope, selector } from './sandbox'

export function initHistoryFolders(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS padorca_history_folders (
      scope TEXT NOT NULL, id TEXT NOT NULL, root TEXT NOT NULL, cwd TEXT NOT NULL,
      PRIMARY KEY (scope, id), UNIQUE (scope, cwd)
    );
  `)
}

export async function listWorkspaces(
  ctx: RuntimeContext,
  sessionCwds?: readonly (string | null)[],
  removedCwds: readonly string[] = []
): Promise<Workspace[]> {
  const rootUsageChanged =
    sessionCwds &&
    setRootUsage(ctx, sessionCwds.some((cwd) => !cwd || cwd === '.') ? 'session' : null)
  const repos = await listRepos(ctx)
  const result = await scan(repos, (repo) => checkouts(ctx, repo))
  const root = repos[0]?.root ?? (await sandboxRoot(ctx))
  if (!sessionCwds) {
    return [...result, ...(await listSessionFolders(ctx, root))]
  }
  const loaded = new Set(result.map((item) => item.cwd))
  const missing = new Set(removedCwds)
  const additional = await scan([...new Set(sessionCwds)], async (value) => {
    const cwd = relativePath(value || '.', true)
    const home = botHomeAccess(ctx, cwd)
    if (home === 'foreign') {
      missing.add(cwd)
    }
    if (home || loaded.has(cwd)) {
      return []
    }
    try {
      return [await register(ctx, root, cwd)]
    } catch (error) {
      if (error instanceof RuntimeError && error.code === 'not_found') {
        missing.add(cwd)
        return []
      }
      throw error
    }
  })
  const newRepos = new Map(additional.map((item) => [item.id, item]))
  for (const repo of repos) {
    newRepos.delete(repo.id)
  }
  if (newRepos.size) {
    result.push(...(await scan([...newRepos.values()], (repo) => checkouts(ctx, repo))))
  }
  const changed = syncHistory(ctx, root, missing)
  if (newRepos.size || changed || rootUsageChanged) {
    publishClientEvent(ctx, { type: 'reposChanged' })
  }
  const folders = await listSessionFolders(ctx, root)
  return [
    ...result.filter((entry) => !botHomeAccess(ctx, entry.cwd)),
    ...folders,
    ...historyFolders(ctx).map((item) => item.worktree)
  ]
}

// Only an authorized session inventory can populate these temporary read-only locations.
function syncHistory(ctx: RuntimeContext, root: string, missing: Set<string>): boolean {
  const owner = scope(ctx)
  const previous = ctx.db
    .prepare('SELECT cwd FROM padorca_history_folders WHERE scope=?')
    .all(owner)
  const known = new Set(previous.map((row) => String(row.cwd)))
  let changed = false
  for (const cwd of known) {
    if (missing.has(cwd)) {
      continue
    }
    ctx.db.prepare('DELETE FROM padorca_history_folders WHERE scope=? AND cwd=?').run(owner, cwd)
    changed = true
  }
  for (const cwd of missing) {
    if (known.has(cwd)) {
      continue
    }
    const id = `history-${createHash('sha256')
      .update(JSON.stringify([owner, cwd]))
      .digest('hex')}`
    ctx.db
      .prepare('INSERT INTO padorca_history_folders(scope,id,root,cwd) VALUES(?,?,?,?)')
      .run(owner, id, root, cwd)
    changed = true
  }
  return changed
}

export function historyFolders(ctx: RuntimeContext) {
  const rows = ctx.db.prepare('SELECT * FROM padorca_history_folders WHERE scope=?').all(scope(ctx))
  return rows
    .filter((row) => botHomeAccess(ctx, String(row.cwd)) !== 'owned')
    .map((row) => {
      const cwd = String(row.cwd)
      const repo = repoFromRow(String(row.root), {
        id: String(row.id),
        cwd,
        kind: 'folder',
        displayName: cwd,
        addedAt: 0
      })
      const worktree: Workspace = {
        ...workspace(ctx, repo, {
          path: repo.path,
          branch: '',
          head: '',
          isBare: false,
          isMainWorktree: true
        }),
        unavailable: true
      }
      return { repo: publicRepo(repo), worktree }
    })
}

export async function catalog(ctx: RuntimeContext) {
  return [
    ...(await listRepos(ctx)).map(publicRepo),
    ...historyFolders(ctx).map((item) => item.repo)
  ]
}

export async function resolveWorkspace(
  ctx: RuntimeContext,
  worktree: string
): Promise<{ cwd: string; path: string; repoId: string; worktreeId: string }> {
  const {
    worktree: { cwd, path, repoId, id }
  } = await resolveCheckout(ctx, worktree)
  return { cwd, path, repoId, worktreeId: id }
}

export async function resolveSessionWorkspace(
  ctx: RuntimeContext,
  value: string | null,
  sessionId: string
): Promise<Workspace | undefined> {
  const cwd = relativePath(value || '.', true)
  const root = await sandboxRoot(ctx)
  const retired = ctx.db
    .prepare(`SELECT 1 FROM padorca_removed_worktree_sessions
    WHERE projectId=? AND agentId=? AND sessionId=?`)
    .get(ctx.projectId, ctx.agentId, sessionId)
  if (retired) {
    return historyWorkspace(ctx, root, cwd)
  }
  const home = botHomeAccess(ctx, cwd)
  if (home === 'owned') {
    return sessionFolderAt(ctx, root, cwd)
  }
  if (home === 'foreign') {
    return historyWorkspace(ctx, root, cwd)
  }
  const registered = ctx.db
    .prepare('SELECT id FROM padorca_repos WHERE scope=? AND cwd=?')
    .get(scope(ctx), cwd)
  try {
    const repo = await register(ctx, root, cwd)
    const id = composeWorktreeId(repo.id, posix.join(root, cwd))
    const item = (await checkouts(ctx, repo, id)).find((entry) => entry.id === id)
    if (!item) {
      return undefined
    }
    const restored = ctx.db
      .prepare(`DELETE FROM padorca_history_folders WHERE scope=? AND cwd=? AND NOT EXISTS (
        SELECT 1 FROM padorca_removed_worktree_sessions WHERE projectId=? AND agentId=? AND cwd=?
      )`)
      .run(scope(ctx), cwd, ctx.projectId, ctx.agentId, cwd)
    const rootUsageChanged = cwd === '.' && setRootUsage(ctx, 'session')
    if (restored.changes || rootUsageChanged || (cwd === repo.cwd && !registered)) {
      publishClientEvent(ctx, { type: 'reposChanged' })
    }
    return item
  } catch (error) {
    if (!(error instanceof RuntimeError) || error.code !== 'not_found') {
      throw error
    }
    return historyWorkspace(ctx, root, cwd)
  }
}

export function historyWorkspace(ctx: RuntimeContext, root: string, cwd: string) {
  const nowMissing = new Set(historyFolders(ctx).map((item) => item.worktree.cwd))
  nowMissing.add(cwd)
  if (syncHistory(ctx, root, nowMissing)) {
    publishClientEvent(ctx, { type: 'reposChanged' })
  }
  return historyFolders(ctx).find((item) => item.worktree.cwd === cwd)?.worktree
}

export async function lookupWorkspace(ctx: RuntimeContext, worktree: string): Promise<Workspace> {
  const id = parse(selector, worktree).replace(/^id:/, '')
  if (id.startsWith('history-')) {
    const match = historyFolders(ctx).find((item) => item.worktree.id === id)
    if (!match) {
      throw new RuntimeError('not_found', 'Session folder not found.')
    }
    return match.worktree
  }
  return (await resolveCheckout(ctx, worktree)).worktree
}
