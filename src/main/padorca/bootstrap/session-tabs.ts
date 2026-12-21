import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import type { RuntimeMobileSessionTabsResult } from '../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { RuntimeMobileSessionClientTab } from '../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import {
  ActivateTab,
  CloseTab,
  WorktreeTabSelector
} from '../../../shared/rpc-contract/session-tabs/session-tabs-schemas-params'
import { SessionTabsSubscribeAllParams } from '../../../shared/rpc-contract/session-tabs/session-tabs-params'
import { RuntimeError, type RuntimeCall, type RuntimeContext, type RuntimeStream } from '../context'
import { closeSessionTab, listSessionInventory, watchSessionTabs } from '../sessions'
import { closeTerminalTab, listAllTerminalTabs, listTerminalTabs } from '../workspace'
import { nextTabRevision, observeChanges } from './tab-changes'

function targetWorktree(params: unknown): string {
  const target = WorktreeTabSelector.strict().safeParse(params)
  const id = target.success ? target.data.worktree.replace(/^id:/, '') : ''
  if (!id) {
    throw new RuntimeError('invalid_argument', 'Expected a workspace selector.')
  }
  return id
}

function selectTab(
  snapshot: RuntimeMobileSessionTabsResult,
  active: RuntimeMobileSessionClientTab | undefined
): RuntimeMobileSessionTabsResult {
  return {
    ...snapshot,
    activeTabId: active?.id ?? null,
    activeTabType: active?.type ?? null,
    tabs: snapshot.tabs.map((tab) => ({ ...tab, isActive: tab === active }))
  }
}

function tabSnapshot(
  worktree: string,
  tabs: RuntimeMobileSessionClientTab[],
  selected: string | undefined,
  revision: ReturnType<typeof nextTabRevision>
): RuntimeMobileSessionTabsResult {
  const active = tabs.find((tab) => tab.id === selected)
  return selectTab(
    {
      worktree,
      ...revision,
      activeGroupId: null,
      activeTabId: null,
      activeTabType: null,
      tabs
    },
    active
  )
}

export function createSessionTabs() {
  const selection = new Map<string, string>()

  async function snapshot(
    ctx: RuntimeContext,
    worktree: string
  ): Promise<RuntimeMobileSessionTabsResult> {
    const revision = nextTabRevision()
    const sessions = await listSessionInventory(ctx)
    const target = sessions.workspaces.find(({ id }) => id === worktree)
    if (!target) {
      throw new RuntimeError('not_found', 'Workspace not found.')
    }
    const terminals = target.unavailable ? [] : await listTerminalTabs(ctx, worktree)
    const tabs = [...(sessions.tabs.get(worktree) ?? []), ...terminals]
    return tabSnapshot(worktree, tabs, selection.get(worktree), revision)
  }

  async function inventory(
    ctx: RuntimeContext,
    chatOnly = false
  ): Promise<RuntimeMobileSessionTabsResult[]> {
    const revision = nextTabRevision()
    const [sessions, terminals] = await Promise.all([
      listSessionInventory(ctx),
      chatOnly ? undefined : listAllTerminalTabs(ctx)
    ])
    return sessions.workspaces.map(({ id }) =>
      tabSnapshot(
        id,
        [...(sessions.tabs.get(id) ?? []), ...(terminals?.get(id) ?? [])],
        selection.get(id),
        revision
      )
    )
  }

  async function tabTarget(ctx: RuntimeContext, target: z.infer<typeof ActivateTab>) {
    const worktree = targetWorktree({ worktree: target.worktree })
    const current = await snapshot(ctx, worktree)
    const tab = current.tabs.find((entry) =>
      entry.type === 'terminal'
        ? (entry.id === target.tabId || entry.parentTabId === target.tabId) &&
          (!target.leafId || entry.leafId === target.leafId)
        : entry.id === target.tabId
    )
    if (!tab) {
      throw new RuntimeError('not_found', 'Tab not found in this workspace.')
    }
    return { worktree, tab, current }
  }

  const calls: Record<string, RuntimeCall> = {
    'session.tabs.list': async (ctx, params) => snapshot(ctx, targetWorktree(params)),
    'session.tabs.listAll': async (ctx) => ({ snapshots: await inventory(ctx) }),
    'session.tabs.activate': async (ctx, params) => {
      const result = ActivateTab.strict().safeParse(params)
      if (!result.success) {
        throw new RuntimeError('invalid_argument', 'Unsupported tab activation.')
      }
      const { worktree, tab, current } = await tabTarget(ctx, result.data)
      ctx.signal.throwIfAborted()
      selection.set(worktree, tab.id)
      return selectTab(current, tab)
    },
    'session.tabs.close': async (ctx, params) => {
      const result = CloseTab.strict().safeParse(params)
      if (
        !result.success ||
        result.data.person ||
        result.data.retiredChatSessionId ||
        result.data.reason === 'replay'
      ) {
        throw new RuntimeError('invalid_argument', 'Unsupported tab close request.')
      }
      const { worktree, tab } = await tabTarget(ctx, result.data)
      if (tab.isPinned && !result.data.force) {
        throw new RuntimeError('forbidden', 'This tab is pinned.')
      }
      if (
        result.data.terminal &&
        (tab.type !== 'terminal' || tab.terminal !== result.data.terminal)
      ) {
        throw new RuntimeError('not_found', 'The terminal has changed.')
      }
      if (tab.type === 'agent-session') {
        await closeSessionTab(ctx, tab.sessionId)
      } else if (tab.type === 'terminal') {
        await closeTerminalTab(ctx, worktree, tab.id)
      } else {
        throw new RuntimeError('invalid_argument', 'Unsupported tab type.')
      }
      if (selection.get(worktree) === tab.id) {
        selection.delete(worktree)
      }
      return { closed: true }
    }
  }

  async function watchTabs(
    ctx: RuntimeContext,
    emit: (value: unknown) => void,
    worktree?: string,
    chatOnly = false
  ): Promise<void> {
    let previous: Map<string, RuntimeMobileSessionTabsResult> | undefined
    let dirty = true
    let wake: (() => void) | undefined
    const stop = observeChanges(ctx, (event) => {
      if (event !== 'tabs') {
        return
      }
      dirty = true
      wake?.()
    })
    const abort = () => wake?.()
    ctx.signal.addEventListener('abort', abort, { once: true })
    try {
      while (!ctx.signal.aborted) {
        if (!dirty) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          wake = undefined
          continue
        }
        dirty = false
        const snapshots = worktree
          ? [await snapshot(ctx, worktree)]
          : await inventory(ctx, chatOnly)
        if (ctx.signal.aborted) {
          return
        }
        const next = new Map(snapshots.map((row) => [row.worktree, row]))
        if (!previous) {
          emit(worktree ? { type: 'snapshot', ...snapshots[0] } : { type: 'snapshots', snapshots })
        } else {
          for (const row of snapshots) {
            const old = previous.get(row.worktree)
            if (!old || !isDeepStrictEqual(old.tabs, row.tabs)) {
              emit({ type: 'updated', ...row })
            }
          }
          for (const id of previous.keys()) {
            if (!next.has(id)) {
              emit({
                type: 'updated',
                worktree: id,
                removed: true,
                ...nextTabRevision(),
                activeGroupId: null,
                activeTabId: null,
                activeTabType: null,
                tabs: []
              })
            }
          }
        }
        previous = next
      }
    } finally {
      ctx.signal.removeEventListener('abort', abort)
      stop()
    }
  }

  const streams: Record<string, RuntimeStream> = {
    'session.tabs.subscribe': async (ctx, params, emit) =>
      watchTabs(ctx, emit, targetWorktree(params)),
    'session.tabs.subscribeAll': async (ctx, params, emit) => {
      const result = SessionTabsSubscribeAllParams.safeParse(params)
      if (!result.success) {
        throw new RuntimeError('invalid_argument', 'Unsupported tab subscription scope.')
      }
      await Promise.race([
        watchTabs(ctx, emit, undefined, result.data?.scope === 'agent-sessions'),
        watchSessionTabs(ctx)
      ])
    }
  }

  return { calls, streams }
}
