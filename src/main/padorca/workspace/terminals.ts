import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Terminal } from '@paddockai/server'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { RuntimeMobileSessionTerminalClientTab } from '../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import { publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeContext } from '../context'
import { resolveCheckout } from './catalog'
import {
  inside,
  invalid,
  parse,
  relativePath,
  scope,
  selector,
  statPath,
  unsupported,
  verifyPaths
} from './sandbox'

export function initTerminals(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_terminals (
    scope TEXT NOT NULL, handle TEXT NOT NULL, tabId TEXT NOT NULL, leafId TEXT NOT NULL,
    worktreeId TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT NOT NULL, createdAt TEXT NOT NULL,
    PRIMARY KEY (scope, handle), UNIQUE (scope, tabId, leafId)
  )`)
}

const terminalRow = lazyZodSchema(() =>
  z.object({
    handle: z.string(),
    tabId: z.string(),
    leafId: z.string(),
    worktreeId: z.string(),
    title: z.string(),
    cwd: z.string(),
    createdAt: z.string()
  })
)
export type Row = z.infer<typeof terminalRow>
export const viewport = lazyZodSchema(() =>
  z.object({ cols: z.int().min(1).max(1024), rows: z.int().min(1).max(500) })
)

export function notFound(): never {
  throw new RuntimeError('terminal_not_found', 'Terminal not found on this agent.')
}

export function asTab(row: Row, active = false): RuntimeMobileSessionTerminalClientTab {
  return {
    type: 'terminal',
    status: 'ready',
    terminal: row.handle,
    id: `${row.tabId}::${row.leafId}`,
    parentTabId: row.tabId,
    leafId: row.leafId,
    ptyId: row.handle,
    incarnationId: row.handle,
    title: row.title,
    viewMode: 'terminal',
    isActive: active,
    startupCwd: row.cwd
  }
}

function matches(row: Row, terminal: Terminal): boolean {
  return (
    terminal.id === row.handle && terminal.createdAt === row.createdAt && terminal.cwd === row.cwd
  )
}

export async function liveRows(ctx: RuntimeContext, worktreeId?: string): Promise<Row[]> {
  const rows = ctx.db
    .prepare(
      'SELECT * FROM padorca_terminals WHERE scope=? AND (? IS NULL OR worktreeId=?) ORDER BY createdAt'
    )
    .all(scope(ctx), worktreeId ?? null, worktreeId ?? null)
    .map((row) => parse(terminalRow, row))
  if (!rows.length) {
    return []
  }
  const terminals = await ctx.agent.terminals.list({ signal: ctx.signal })
  const active = new Map(terminals.map((terminal) => [terminal.id, terminal]))
  return rows.filter((row) => {
    const terminal = active.get(row.handle)
    return terminal?.state === 'running' && matches(row, terminal)
  })
}

export async function listAllTerminalTabs(
  ctx: RuntimeContext
): Promise<Map<string, RuntimeMobileSessionTerminalClientTab[]>> {
  const groups = new Map<string, RuntimeMobileSessionTerminalClientTab[]>()
  for (const row of await liveRows(ctx)) {
    const tabs = groups.get(row.worktreeId) ?? []
    tabs.push(asTab(row))
    groups.set(row.worktreeId, tabs)
  }
  return groups
}

export async function listTerminalTabs(
  ctx: RuntimeContext,
  worktreeId: string
): Promise<RuntimeMobileSessionTerminalClientTab[]> {
  return (await liveRows(ctx, worktreeId.replace(/^id:/, ''))).map((row) => asTab(row))
}

export async function ownedTerminal(ctx: RuntimeContext, handle: unknown) {
  const record = ctx.db
    .prepare('SELECT * FROM padorca_terminals WHERE scope=? AND handle=?')
    .get(scope(ctx), parse(selector, handle))
  if (!record) {
    notFound()
  }
  const row = parse(terminalRow, record)
  const terminal = await ctx.agent.terminals.get(row.handle, { signal: ctx.signal })
  if (!matches(row, terminal)) {
    notFound()
  }
  return { row, terminal }
}

export function noManagedTerminal(): never {
  throw new RuntimeError('runtime_error', 'agent_launch_unsupported')
}

export async function openTerminal(ctx: RuntimeContext, p: Record<string, unknown>): Promise<Row> {
  if (
    p.agent ||
    p.agentPrompt ||
    p.launchAgent ||
    p.launchConfig ||
    p.launchToken ||
    p.resumeProviderSession ||
    p.sourceChatFork ||
    p.viewMode === 'chat' ||
    p.command ||
    p.startupCommand ||
    p.startupAgent ||
    p.agentCommand ||
    p.agentArgs ||
    p.trustWorktreeId
  ) {
    noManagedTerminal()
  }
  if (p.shell || p.shellOverride || p.env || p.envToDelete || p.reconcileExisting) {
    unsupported('Only the default sandbox shell is supported.')
  }
  const { root, worktree } = await resolveCheckout(ctx, p.worktree)
  const requested = parse(selector.optional(), p.cwd)
  const dir = !requested
    ? '.'
    : posix.isAbsolute(requested)
      ? inside(worktree.path, requested)
      : relativePath(requested, true)
  const cwd = posix.join(worktree.cwd, dir)
  if (dir !== '.') {
    await verifyPaths(ctx, root, [cwd])
    if (!(await statPath(ctx, cwd))?.isDirectory) {
      invalid('Terminal folder not found.')
    }
  }
  const tabId = parse(
    z
      .string()
      .min(1)
      .max(256)
      .regex(/^[^:\p{Cc}]+$/u),
    p.tabId ?? randomUUID()
  )
  const leafId = parse(z.uuid(), p.leafId ?? randomUUID())
  const title = parse(z.string().min(1).max(256), p.title || 'Terminal')
  const size = parse(viewport, p.viewport ?? { cols: p.cols ?? 80, rows: p.rows ?? 24 })
  const handle = `term_${randomUUID()}`
  const owner = scope(ctx)
  const opened = await ctx.agent.terminals.open(handle, { cwd, ...size }, { signal: ctx.signal })
  if (opened.id !== handle) {
    notFound()
  }
  try {
    if (
      opened.state !== 'running' ||
      (opened.cwd !== cwd && opened.cwd !== posix.join(root, cwd))
    ) {
      throw new RuntimeError(
        'terminal_unavailable',
        'The shell did not start in the requested workspace.'
      )
    }
    ctx.signal.throwIfAborted()
    ctx.db
      .prepare(`INSERT INTO padorca_terminals(scope,handle,tabId,leafId,worktreeId,title,cwd,createdAt)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(owner, handle, tabId, leafId, worktree.id, title, opened.cwd, opened.createdAt)
  } catch (error) {
    await ctx.agent.terminals.close(handle).catch(() => undefined)
    throw error
  }
  publishTabsChanged(ctx)
  return {
    handle,
    tabId,
    leafId,
    worktreeId: worktree.id,
    title,
    cwd: opened.cwd,
    createdAt: opened.createdAt
  }
}

export async function closeTerminal(ctx: RuntimeContext, handle: unknown) {
  const { row, terminal } = await ownedTerminal(ctx, handle)
  await ctx.agent.terminals.close(row.handle, { signal: ctx.signal })
  ctx.db
    .prepare('DELETE FROM padorca_terminals WHERE scope=? AND handle=?')
    .run(scope(ctx), row.handle)
  publishTabsChanged(ctx)
  return { handle: row.handle, tabId: row.tabId, ptyKilled: terminal.state === 'running' }
}

export async function closeTerminalTab(
  ctx: RuntimeContext,
  worktreeId: string,
  tabId: string
): Promise<void> {
  const entry = ctx.db
    .prepare(
      `SELECT handle FROM padorca_terminals WHERE scope=? AND worktreeId=? AND tabId || '::' || leafId=?`
    )
    .get(scope(ctx), worktreeId.replace(/^id:/, ''), tabId)
  if (!entry) {
    notFound()
  }
  await closeTerminal(ctx, entry.handle)
}
