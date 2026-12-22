import { posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Bot } from '../../../shared/bot-types'
import { BotSchema } from '../../../shared/bots/bot-record-schemas'
import type { FolderWorkspace } from '../../../shared/folder-workspaces/folder-workspace-types'
import type { FolderWorkspacePathStatus } from '../../../shared/folder-workspaces/folder-workspace-path-status'
import { folderWorkspaceToWorktree } from '../../../shared/folder-workspaces/folder-workspace-worktree'
import {
  createProjectGroup,
  normalizeProjectGroups
} from '../../../shared/project/groups/project-groups'
import {
  FolderWorkspacePathStatus as PathStatusRequest,
  FolderWorkspaceSelector
} from '../../../shared/rpc-contract/workspaces/folder-workspace-params'
import { ORCA_SIDEBAR_INPUTS_IS_MAIN } from '../../../shared/sidebar-list/feed/sidebar-inputs-switch'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { composeWorktreeId } from '../../../shared/worktree/id'
import { isBotsProjectGroup } from '../../bots/bot-home'
import { botsHomeCreateInput } from '../../bots/bot-home-allocation'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import type { Workspace } from './catalog'
import {
  directoryInput,
  invalid,
  params,
  parse,
  sandboxRoot,
  scan,
  scope,
  statPath,
  verifyPaths
} from './sandbox'

const botsRoot = '.orca/bots'
const home = lazyZodSchema(() =>
  z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/),
    name: BotSchema.shape.name,
    agent: BotSchema.shape.agent,
    cwd: z
      .string()
      .refine(
        (cwd) =>
          cwd.startsWith(`${botsRoot}/`) &&
          BotSchema.shape.folder.safeParse(cwd.slice(botsRoot.length + 1)).success
      )
  })
)
const registration = lazyZodSchema(() =>
  home.extend({ projectGroupId: z.string(), createdAt: z.number() })
)
type Registration = z.infer<typeof registration>

export function initFolderWorkspaces(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS padorca_bot_groups (
      scope TEXT PRIMARY KEY, id TEXT NOT NULL, name TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS padorca_bot_homes (
      scope TEXT NOT NULL REFERENCES padorca_bot_groups(scope), id TEXT NOT NULL,
      projectId TEXT NOT NULL, agentId TEXT NOT NULL, cwd TEXT NOT NULL,
      name TEXT NOT NULL, agent TEXT NOT NULL, createdAt INTEGER NOT NULL,
      PRIMARY KEY (scope, id), UNIQUE (projectId, agentId, cwd)
    );
  `)
}

function groups(ctx: RuntimeContext, parentPath: string) {
  return normalizeProjectGroups(
    ctx.db
      .prepare(`SELECT id, name, createdAt, createdAt AS updatedAt, ? AS parentPath
    FROM padorca_bot_groups WHERE scope=?`)
      .all(parentPath, scope(ctx))
  )
}

const homes = `SELECT h.id, h.name, h.agent, h.cwd, h.createdAt, g.id AS projectGroupId
  FROM padorca_bot_homes h JOIN padorca_bot_groups g USING(scope) WHERE h.scope=?`

function registrations(ctx: RuntimeContext): Registration[] {
  return ctx.db
    .prepare(`${homes} ORDER BY h.createdAt DESC, h.name`)
    .all(scope(ctx))
    .map((row) => parse(registration, row))
}

function byId(ctx: RuntimeContext, id: string) {
  const row = ctx.db.prepare(`${homes} AND h.id=?`).get(scope(ctx), id)
  return row && parse(registration, row)
}

// A directory reservation is not evidence that any particular SDK session belongs to a bot.
export function botHomeAccess(ctx: RuntimeContext, cwd: string | null): 'owned' | 'foreign' | null {
  const owner = scope(ctx)
  if (!cwd?.startsWith(`${botsRoot}/`)) {
    return null
  }
  const row = ctx.db
    .prepare(`SELECT scope=? AS owned FROM padorca_bot_homes
    WHERE projectId=? AND agentId=? AND cwd=?`)
    .get(owner, ctx.projectId, ctx.agentId, cwd)
  return row ? (row.owned ? 'owned' : 'foreign') : null
}

export function assertOrdinaryWorkspace(ctx: RuntimeContext, cwd: string): void {
  if (botHomeAccess(ctx, cwd)) {
    throw new RuntimeError('not_found', 'Repository not found on this agent.')
  }
}

function folder(root: string, row: Registration): FolderWorkspace {
  return {
    id: row.id,
    projectGroupId: row.projectGroupId,
    name: row.name,
    folderPath: posix.join(root, row.cwd),
    connectionId: null,
    linkedTask: null,
    linkedTaskSourceContext: null,
    comment: '',
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: row.createdAt,
    createdWithAgent: row.agent,
    lastActivityAt: ORCA_SIDEBAR_INPUTS_IS_MAIN ? row.createdAt : 0,
    createdAt: row.createdAt,
    updatedAt: row.createdAt
  }
}

async function pathStatus(
  ctx: RuntimeContext,
  root: string,
  cwd: string
): Promise<FolderWorkspacePathStatus> {
  const path = posix.join(root, cwd)
  try {
    await verifyPaths(ctx, root, [cwd])
    const stat = await statPath(ctx, cwd)
    return stat?.isDirectory
      ? { path, exists: true }
      : { path, exists: false, reason: stat ? 'not-directory' : 'missing' }
  } catch (error) {
    if (error instanceof RuntimeError && error.code === 'not_found') {
      return { path, exists: false, reason: 'missing' }
    }
    if (
      error instanceof RuntimeError &&
      (error.code === 'invalid_params' || error.code === 'command_failed')
    ) {
      return { path, exists: false, reason: 'unavailable' }
    }
    throw error
  }
}

function notFound(): never {
  throw new RuntimeError('not_found', 'folder_workspace_path_scope_not_found')
}

export async function registerBotHome(
  ctx: RuntimeContext,
  input: { id: string; name: string; cwd: string; agent: Bot['agent'] }
): Promise<FolderWorkspace> {
  const { id, name, cwd, agent } = parse(home, input)
  const root = await sandboxRoot(ctx)
  const status = await pathStatus(ctx, root, cwd)
  if (!status.exists) {
    invalid('Directory not found.')
  }
  const owner = scope(ctx)
  const previous = ctx.db
    .prepare('SELECT id, kind FROM padorca_repos WHERE scope=? AND cwd=?')
    .get(owner, cwd)
  if (previous?.kind === 'git' || botHomeAccess(ctx, cwd) === 'foreign') {
    throw new RuntimeError('forbidden', 'bot_folder_not_owned')
  }
  const parent = posix.join(root, botsRoot)
  const creation = botsHomeCreateInput(
    {
      getProjectGroups: () => groups(ctx, parent),
      createProjectGroup: (args) => {
        const group = createProjectGroup({ ...args, tabOrder: 0 })
        ctx.db
          .prepare('INSERT INTO padorca_bot_groups(scope,id,name,createdAt) VALUES(?,?,?,?)')
          .run(owner, group.id, group.name, group.createdAt)
        return group
      }
    },
    parent,
    { name, agent, folderPath: status.path }
  )
  const saved = ctx.db
    .prepare(`INSERT INTO padorca_bot_homes(scope,id,projectId,agentId,name,cwd,agent,createdAt)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(owner, id, ctx.projectId, ctx.agentId, creation.name, cwd, agent, Date.now())
  const row = byId(ctx, id)
  if (
    !row ||
    row.cwd !== cwd ||
    row.name !== name ||
    row.agent !== agent ||
    row.projectGroupId !== creation.projectGroupId
  ) {
    throw new RuntimeError('conflict', 'bot_folder_not_owned')
  }
  if (saved.changes) {
    // An authorized session may have exposed this directory before the home was registered.
    if (previous) {
      ctx.db
        .prepare('UPDATE padorca_terminals SET worktreeId=? WHERE scope=? AND worktreeId=?')
        .run(folderWorkspaceKey(id), owner, composeWorktreeId(String(previous.id), status.path))
    }
    publishClientEvent(ctx, { type: 'reposChanged' })
    publishTabsChanged(ctx)
  }
  return folder(root, row)
}

async function sessionFolder(
  ctx: RuntimeContext,
  root: string,
  row: Registration
): Promise<Workspace> {
  const tree = folderWorkspaceToWorktree(folder(root, row))
  const { path, head, branch, isBare, isMainWorktree } = tree
  const status = await pathStatus(ctx, root, row.cwd)
  return {
    ...tree,
    cwd: row.cwd,
    parentWorktreeId: null,
    childWorktreeIds: [],
    lineage: null,
    git: { path, head, branch, isBare, isMainWorktree },
    ...(!status.exists ? { unavailable: true } : {})
  }
}

export async function sessionFolderAt(ctx: RuntimeContext, root: string, cwd: string) {
  const row = ctx.db.prepare(`${homes} AND h.cwd=?`).get(scope(ctx), cwd)
  return row && sessionFolder(ctx, root, parse(registration, row))
}

export function listSessionFolders(ctx: RuntimeContext, root: string) {
  return scan(registrations(ctx), async (row) => [await sessionFolder(ctx, root, row)])
}

export async function resolveFolder(ctx: RuntimeContext, id: string) {
  const row = byId(ctx, id) ?? notFound()
  const root = await sandboxRoot(ctx)
  const worktree = await sessionFolder(ctx, root, row)
  if (worktree.unavailable) {
    notFound()
  }
  return { root, worktree }
}

export const folderWorkspaceCalls: Record<string, RuntimeCall> = {
  'projectGroup.list': async (ctx, value) => {
    params(ctx, value)
    return { groups: groups(ctx, botsRoot).filter((group) => !isBotsProjectGroup(group, botsRoot)) }
  },
  'folderWorkspace.list': async (ctx, value) => {
    params(ctx, value)
    const rows = registrations(ctx)
    if (!rows.length) {
      return { folderWorkspaces: [] }
    }
    const root = await sandboxRoot(ctx)
    return { folderWorkspaces: rows.map((row) => folder(root, row)) }
  },
  'folderWorkspace.show': async (ctx, value) => {
    const { folderWorkspaceId } = parse(FolderWorkspaceSelector, params(ctx, value))
    const row = byId(ctx, folderWorkspaceId)
    return { folderWorkspace: row ? folder(await sandboxRoot(ctx), row) : null }
  },
  'folderWorkspace.getPathStatus': async (ctx, value) => {
    const request = parse(PathStatusRequest, params(ctx, value))
    const root = await sandboxRoot(ctx)
    let cwd: string
    if (request.scope === 'folder-workspace') {
      cwd = byId(ctx, request.folderWorkspaceId)?.cwd ?? notFound()
    } else if (request.scope === 'project-group') {
      cwd =
        groups(ctx, botsRoot).find((group) => group.id === request.projectGroupId)?.parentPath ??
        notFound()
    } else {
      cwd = directoryInput(root, request.path)
    }
    const status = await pathStatus(ctx, root, cwd)
    return { status: request.scope === 'path' ? { ...status, path: request.path } : status }
  }
}
