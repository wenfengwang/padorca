import type { TerminalConnection } from '@paddockai/server'
import { z } from 'zod'
import { makePaneKey, parsePaneKey } from '../../../shared/workspace-layout/stable-pane-id'
import { nextTabRevision } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { resolveCheckout } from './catalog'
import { listWorkspaces } from './session-folders'
import { invalid, params, parse, scope, selector, unsupported } from './sandbox'
import {
  asTab,
  closeTerminal,
  liveRows,
  noManagedTerminal,
  notFound,
  openTerminal,
  ownedTerminal,
  viewport,
  type Row
} from './terminals'

function identity(row: Row) {
  return {
    handle: row.handle,
    tabId: row.tabId,
    leafId: row.leafId,
    worktreeId: row.worktreeId,
    paneKey: makePaneKey(row.tabId, row.leafId),
    title: row.title,
    ptyId: row.handle,
    incarnationId: row.handle,
    executionHostId: 'local' as const,
    hostPlatform: 'linux' as const
  }
}

async function withConnection(
  ctx: RuntimeContext,
  handle: unknown,
  action: (connection: TerminalConnection) => void
) {
  const { row, terminal } = await ownedTerminal(ctx, handle)
  if (terminal.state !== 'running') {
    notFound()
  }
  const connection = ctx.agent.terminals.attach(row.handle, { signal: ctx.signal })
  try {
    for await (const event of connection) {
      if (event.kind === 'connection' && event.state === 'open') {
        action(connection)
        return row.handle
      }
      if (event.kind === 'exit') {
        break
      }
    }
    throw new RuntimeError('no_connected_pty', 'Terminal is not connected.')
  } finally {
    connection.close()
  }
}

function summary(row: Row, worktree: { path: string; branch: string }, connected: boolean) {
  return {
    ...identity(row),
    worktreePath: worktree.path,
    branch: worktree.branch,
    connected,
    writable: connected,
    lastOutputAt: null,
    preview: ''
  }
}

export const terminalCalls: Record<string, RuntimeCall> = {
  'terminal.createAgentSession': async () => noManagedTerminal(),
  'terminal.ensureAgentSession': async () => noManagedTerminal(),
  'terminal.create': async (ctx, p) => ({
    terminal: identity(await openTerminal(ctx, params(ctx, p)))
  }),
  'session.tabs.createTerminal': async (ctx, value) => {
    const p = params(ctx, value)
    const row = await openTerminal(ctx, p)
    return { tab: asTab(row, p.select !== false), ...nextTabRevision() }
  },
  'terminal.close': async (ctx, p) => ({
    close: await closeTerminal(ctx, params(ctx, p).terminal)
  }),
  'terminal.list': async (ctx, value) => {
    const p = params(ctx, value)
    const id = parse(selector.optional(), p.worktree)?.replace(/^id:/, '')
    const handles = parse(z.array(selector).max(1024).optional(), p.handles)
    const limit = parse(z.int().positive(), p.limit ?? 10000)
    const rows = (await liveRows(ctx, id)).filter((row) => !handles || handles.includes(row.handle))
    const trees = rows.length ? await listWorkspaces(ctx) : []
    const terminals = rows.flatMap((row) => {
      const tree = trees.find((item) => item.id === row.worktreeId)
      return tree && !tree.unavailable ? [summary(row, tree, true)] : []
    })
    return {
      terminals: terminals.slice(0, limit),
      totalCount: terminals.length,
      truncated: terminals.length > limit
    }
  },
  'terminal.show': async (ctx, p) => {
    const { row, terminal } = await ownedTerminal(ctx, params(ctx, p).terminal)
    const { worktree } = await resolveCheckout(ctx, row.worktreeId)
    return {
      terminal: {
        ...summary(row, worktree, terminal.state === 'running'),
        paneRuntimeId: 0,
        rendererGraphEpoch: 0
      }
    }
  },
  'terminal.resolvePane': async (ctx, value) => {
    const p = params(ctx, value)
    const pane = parsePaneKey(parse(selector, p.paneKey))
    if (!pane) {
      invalid()
    }
    const result = ctx.db
      .prepare(
        'SELECT handle,worktreeId FROM padorca_terminals WHERE scope=? AND tabId=? AND leafId=?'
      )
      .get(scope(ctx), pane.tabId, pane.leafId)
    if (!result || (p.worktreeId != null && p.worktreeId !== result.worktreeId)) {
      notFound()
    }
    const { row, terminal } = await ownedTerminal(ctx, result.handle)
    return { terminal: { ...identity(row), connected: terminal.state === 'running' } }
  },
  'terminal.send': async (ctx, value) => {
    const p = params(ctx, value)
    if (p.agentPrompt || p.requireAgentStatus || p.requireStartupDialog || p.resolvedLaunchDraft) {
      noManagedTerminal()
    }
    if (p.requireWriteSettlement || p.inputSequence) {
      unsupported('The terminal does not support acknowledged input.')
    }
    const text =
      parse(z.string().max(1024 * 1024), p.text ?? '') +
      (p.enter === true ? '\r' : '') +
      (p.interrupt === true ? '\x03' : '')
    if (!text || Buffer.byteLength(text) > 1024 * 1024) {
      invalid()
    }
    const handle = await withConnection(ctx, p.terminal, (connection) => connection.write(text))
    return { send: { handle, accepted: true, bytesWritten: Buffer.byteLength(text) } }
  },
  'terminal.updateViewport': async (ctx, value) => {
    const p = params(ctx, value)
    const { cols, rows } = parse(viewport, p.viewport)
    await withConnection(ctx, p.terminal, (connection) => connection.resize(cols, rows))
    return { cols, rows }
  }
}
