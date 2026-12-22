import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { parseWorktreeList } from '../../../shared/git/worktrees/git-worktree-porcelain-parser'
import { DEFAULT_REPO_BADGE_COLOR } from '../../../shared/repository/appearance/repo-badge-color'
import type { Repo, RepoKind } from '../../../shared/repository/repo-types'
import type { RuntimeWorktreeRecord } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import { composeWorktreeId, splitWorktreeId } from '../../../shared/worktree/id'
import type { GitWorktreeInfo } from '../../../shared/worktree/types'
import { folderIdOfSelector } from '../../../shared/workspace/identity/workspace-scope'
import { RuntimeError, type RuntimeContext } from '../context'
import { assertOrdinaryWorkspace, resolveFolder } from './folder-workspaces'
import { visibleRepos } from './root-usage'
import {
  git,
  gitIdentity,
  inside,
  invalid,
  parse,
  readEntries,
  relativePath,
  sandboxRoot,
  scan,
  scope,
  selector,
  statPath,
  stdout,
  verifyPaths
} from './sandbox'

export function initCatalog(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS padorca_repos (
      scope TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT NOT NULL, kind TEXT NOT NULL,
      displayName TEXT NOT NULL, addedAt INTEGER NOT NULL,
      PRIMARY KEY (scope, id), UNIQUE (scope, cwd)
    );
    CREATE TABLE IF NOT EXISTS padorca_worktree_metadata (
      scope TEXT NOT NULL, id TEXT NOT NULL, metadata TEXT NOT NULL,
      PRIMARY KEY (scope, id)
    );
  `)
}

const registration = lazyZodSchema(() =>
  z.object({
    id: z.string(),
    cwd: z.string(),
    kind: z.enum(['git', 'folder']),
    displayName: z.string(),
    addedAt: z.number()
  })
)

export const metadata = lazyZodSchema(() =>
  z.object({
    displayName: z.string().max(256).optional(),
    comment: z.string().max(4096).optional(),
    isPinned: z.boolean().optional(),
    isUnread: z.boolean().optional(),
    isArchived: z.boolean().optional(),
    workspaceStatus: z.string().max(128).optional(),
    manualOrder: z.number().optional(),
    sortOrder: z.number().optional(),
    lastActivityAt: z.number().optional(),
    baseRef: z.string().max(256).optional(),
    createdAt: z.number().optional()
  })
)

type Registration = z.infer<typeof registration>
export type RegisteredRepo = Repo & { kind: RepoKind; cwd: string; root: string }
export type Workspace = RuntimeWorktreeRecord & { cwd: string; unavailable?: true }

export function repoFromRow(root: string, row: Registration): RegisteredRepo {
  return {
    ...row,
    root,
    displayName:
      row.cwd === '.' && row.displayName === posix.basename(root) ? 'Workspace' : row.displayName,
    path: posix.join(root, relativePath(row.cwd, true)),
    badgeColor: DEFAULT_REPO_BADGE_COLOR
  }
}

export function publicRepo({ root: _root, cwd: _cwd, ...repo }: RegisteredRepo): Repo {
  return repo
}

function saveRepo(
  ctx: RuntimeContext,
  root: string,
  cwd: string,
  kind: RepoKind,
  displayName?: string
): RegisteredRepo {
  assertOrdinaryWorkspace(ctx, cwd)
  const name = displayName || (cwd === '.' ? 'Workspace' : posix.basename(cwd))
  const row = ctx.db
    .prepare(`INSERT INTO padorca_repos(scope,id,cwd,kind,displayName,addedAt)
    VALUES(?,?,?,?,?,?) ON CONFLICT(scope,cwd) DO UPDATE SET kind=excluded.kind,
    displayName=COALESCE(?,padorca_repos.displayName) RETURNING *`)
    .get(scope(ctx), randomUUID(), cwd, kind, name, Date.now(), displayName ?? null)
  return repoFromRow(root, parse(registration, row))
}

export async function register(
  ctx: RuntimeContext,
  root: string,
  cwd: string,
  kind?: RepoKind,
  displayName?: string
): Promise<RegisteredRepo> {
  assertOrdinaryWorkspace(ctx, cwd)
  await verifyPaths(ctx, root, [cwd])
  if (!(await statPath(ctx, cwd))?.isDirectory) {
    invalid('Directory not found.')
  }
  const marker = await statPath(ctx, posix.join(cwd, '.git'))
  if (kind === 'git' && !marker) {
    invalid('This folder is not a Git checkout.')
  }
  const main = marker ? await gitIdentity(ctx, root, cwd) : cwd
  if (marker) {
    await verifyPaths(ctx, root, [main, posix.join(main, '.git')])
  }
  return saveRepo(ctx, root, main, marker ? 'git' : 'folder', displayName)
}

async function discover(ctx: RuntimeContext, root: string): Promise<void> {
  const entries = await readEntries(ctx, '.')
  if (entries.some((entry) => entry.path === '.git')) {
    await register(ctx, root, '.', 'git')
    return
  }
  const children = entries.filter(
    (entry) =>
      entry.type === 'directory' && !entry.path.startsWith('.') && !entry.path.includes('/')
  )
  const discovered = await scan(children, async (entry) => {
    const cwd = relativePath(entry.path)
    const marker = await statPath(ctx, posix.join(cwd, '.git'))
    return marker?.isDirectory ? [await register(ctx, root, cwd, 'git')] : []
  })
  if (!discovered.length) {
    saveRepo(ctx, root, '.', 'folder')
  }
}

export async function listRepos(ctx: RuntimeContext): Promise<RegisteredRepo[]> {
  const root = await sandboxRoot(ctx)
  const query = ctx.db.prepare('SELECT * FROM padorca_repos WHERE scope=? ORDER BY addedAt, id')
  let rows = query.all(scope(ctx))
  if (!rows.length) {
    await discover(ctx, root)
    rows = query.all(scope(ctx))
  }
  const repos = await scan(rows, async (row) => {
    const repo = repoFromRow(root, parse(registration, row))
    await verifyRepo(ctx, repo)
    return [repo]
  })
  return repos.length ? visibleRepos(ctx, repos) : [await register(ctx, root, '.')]
}

export async function getRepo(ctx: RuntimeContext, value: unknown): Promise<RegisteredRepo> {
  const id = parse(selector, value).replace(/^id:/, '')
  const row = ctx.db
    .prepare('SELECT * FROM padorca_repos WHERE scope=? AND id=?')
    .get(scope(ctx), id)
  if (!row) {
    throw new RuntimeError('not_found', 'Repository not found on this agent.')
  }
  const repo = repoFromRow(await sandboxRoot(ctx), parse(registration, row))
  await verifyRepo(ctx, repo)
  return repo
}

async function verifyRepo(ctx: RuntimeContext, repo: RegisteredRepo): Promise<void> {
  assertOrdinaryWorkspace(ctx, repo.cwd)
  const paths = [repo.cwd]
  if (repo.kind === 'git') {
    paths.push(posix.join(repo.cwd, '.git'))
  }
  await verifyPaths(ctx, repo.root, paths)
  if (repo.kind === 'git' && (await gitIdentity(ctx, repo.root, repo.cwd)) !== repo.cwd) {
    invalid('The registered checkout changed.')
  }
  if (repo.kind === 'folder' && !(await statPath(ctx, repo.cwd))?.isDirectory) {
    throw new RuntimeError('not_found', 'Registered folder not found.')
  }
}

function readMetadata(ctx: RuntimeContext, id: string) {
  const row = ctx.db
    .prepare('SELECT metadata FROM padorca_worktree_metadata WHERE scope=? AND id=?')
    .get(scope(ctx), id)
  return parse(metadata, row ? JSON.parse(String(row.metadata)) : {})
}

export function saveMetadata(
  ctx: RuntimeContext,
  id: string,
  updates: z.infer<typeof metadata>
): void {
  const merged = { ...readMetadata(ctx, id), ...updates }
  ctx.db
    .prepare(`INSERT INTO padorca_worktree_metadata(scope,id,metadata) VALUES (?,?,?)
    ON CONFLICT(scope,id) DO UPDATE SET metadata=excluded.metadata`)
    .run(scope(ctx), id, JSON.stringify(merged))
}

export function workspace(
  ctx: RuntimeContext,
  repo: RegisteredRepo,
  info: GitWorktreeInfo
): Workspace {
  const id = composeWorktreeId(repo.id, info.path)
  const label = info.branch.replace(/^refs\/heads\//, '') || posix.basename(info.path)
  return {
    id,
    repoId: repo.id,
    cwd: inside(repo.root, info.path),
    ...info,
    git: info,
    displayName: repo.kind === 'folder' ? repo.displayName : label,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: repo.addedAt,
    parentWorktreeId: null,
    childWorktreeIds: [],
    lineage: null,
    ...readMetadata(ctx, id)
  }
}

export async function checkouts(
  ctx: RuntimeContext,
  repo: RegisteredRepo,
  selectedId?: string
): Promise<Workspace[]> {
  if (repo.kind === 'folder') {
    return [
      workspace(ctx, repo, {
        path: repo.path,
        head: '',
        branch: '',
        isBare: false,
        isMainWorktree: true
      })
    ]
  }
  const args = ['worktree', 'list', '--porcelain']
  let result = await git(ctx, repo.cwd, [...args, '-z'])
  if (result.exitCode === 129) {
    result = await git(ctx, repo.cwd, args)
  }
  const rows = parseWorktreeList(stdout(result, 'Cannot enumerate Git worktrees.'), {
    nulDelimited: true
  }).filter(
    (item) =>
      !item.isBare &&
      !item.prunable &&
      (item.path === repo.root || item.path.startsWith(`${repo.root}/`))
  )
  if (!rows.some((item) => item.isMainWorktree && item.path === repo.path)) {
    invalid('Git checkout no longer matches the repository.')
  }
  return scan(rows, async (info) => {
    if (selectedId && composeWorktreeId(repo.id, info.path) !== selectedId) {
      return []
    }
    const entry = workspace(ctx, repo, info)
    assertOrdinaryWorkspace(ctx, entry.cwd)
    if (!entry.isMainWorktree) {
      await verifyPaths(ctx, repo.root, [entry.cwd, posix.join(entry.cwd, '.git')])
      if ((await gitIdentity(ctx, repo.root, entry.cwd)) !== repo.cwd) {
        invalid('Git worktree no longer belongs to this repository.')
      }
    }
    return [entry]
  })
}

export async function resolveRepositoryCheckout(ctx: RuntimeContext, value: unknown) {
  const id = parse(selector, value).replace(/^id:/, '')
  const parsed = splitWorktreeId(id)
  if (!parsed) {
    invalid('Expected a registered workspace id.')
  }
  const repo = await getRepo(ctx, parsed.repoId)
  const worktree = (await checkouts(ctx, repo, id)).find((entry) => entry.id === id)
  if (!worktree) {
    throw new RuntimeError('not_found', 'Workspace not found on this agent.')
  }
  return { repo, worktree }
}

export async function resolveCheckout(ctx: RuntimeContext, value: unknown) {
  const target = parse(selector, value)
  const folderId = folderIdOfSelector(target)
  if (folderId) {
    return resolveFolder(ctx, folderId)
  }
  const { repo, worktree } = await resolveRepositoryCheckout(ctx, target)
  return { root: repo.root, worktree }
}
