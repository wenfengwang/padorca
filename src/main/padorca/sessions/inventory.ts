import type { Session } from '@paddockai/server'
import { defaultAgentChatLabel } from '../../../shared/agent-session/conversation-naming/agent-session-chat-label'
import type {
  AgentSessionStatusEvent,
  AgentSessionStatusSummary
} from '../../../shared/agent-session/agent-session-wire'
import type { RuntimeMobileSessionAgentTab } from '../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import {
  folderIdOfSelector,
  folderWorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'
import { publishTabsChanged } from '../bootstrap/tab-changes'
import { verifyHome } from '../bots/home'
import { botSession } from '../bots/store'
import { RuntimeError, type RuntimeContext } from '../context'
import {
  botHomeAccess,
  listWorkspaces,
  resolveSessionWorkspace,
  resolveWorkspace
} from '../workspace'
import { belongs, nativeAgent, openChat, sessionTabs, setChatHidden } from './access'
import { permissionChoice } from './catalog'

export function titleOf(session: Session) {
  const title = session.metadata.title
  return typeof title === 'string' ? title.trim().slice(0, 256) || undefined : undefined
}

function cwd(session: Session) {
  return session.cwd || '.'
}

export async function creationDirectory(ctx: RuntimeContext, worktree: string) {
  const { cwd } = await resolveWorkspace(ctx, worktree)
  return folderIdOfSelector(worktree) && botHomeAccess(ctx, cwd) ? null : cwd
}

export async function requireWorkspace(ctx: RuntimeContext, session: Session): Promise<void> {
  const home = botSession(ctx, session)
  if (home) {
    await verifyHome(ctx, home.bot)
  }
  const workspace = await resolveSessionWorkspace(ctx, session.cwd, session.id)
  if (
    !workspace ||
    workspace.unavailable ||
    home === false ||
    (home && workspace.id !== folderWorkspaceKey(home.bot.folderWorkspaceId)) ||
    (await resolveWorkspace(ctx, workspace.id)).cwd !== cwd(session)
  ) {
    throw new RuntimeError(
      'agent_session_workspace_removed',
      'The original workspace is unavailable. Chat history is read-only.'
    )
  }
}

export async function inventory(ctx: RuntimeContext, listed?: Session[]) {
  const all =
    listed ?? (await ctx.agent.sessions.list({ limit: 200 }, { signal: ctx.signal }).all())
  const sessions = all.filter(
    (session) => belongs(ctx, session) && nativeAgent(session.harness, ctx.clientCapabilities)
  )
  const removed = new Set(
    ctx.db
      .prepare(`SELECT sessionId FROM padorca_removed_worktree_sessions
    WHERE projectId=? AND agentId=?`)
      .all(ctx.projectId, ctx.agentId)
      .map((row) => String(row.sessionId))
  )
  const workspaces = await listWorkspaces(
    ctx,
    sessions.filter((item) => !removed.has(item.id)).map(cwd),
    sessions.filter((item) => removed.has(item.id)).map(cwd)
  )
  const current = new Map(
    workspaces.filter((item) => !item.unavailable).map((item) => [item.cwd, item.id])
  )
  const history = new Map(
    workspaces.filter((item) => item.unavailable).map((item) => [item.cwd, item.id])
  )
  const workspaceBySession = new Map<string, string>()
  for (const session of sessions) {
    const path = cwd(session)
    const id = removed.has(session.id)
      ? history.get(path)
      : (current.get(path) ?? history.get(path))
    if (id) {
      workspaceBySession.set(session.id, id)
    }
  }
  return { sessions, workspaces, workspaceBySession }
}

export async function listSessionInventory(ctx: RuntimeContext) {
  const { sessions, workspaces, workspaceBySession } = await inventory(ctx)
  const existing = sessionTabs(ctx)
  const tabs = new Map<string, RuntimeMobileSessionAgentTab[]>(workspaces.map(({ id }) => [id, []]))
  for (const session of sessions) {
    const workspaceId = workspaceBySession.get(session.id)
    const tab = existing.get(session.id)
    const agent = nativeAgent(session.harness)
    if (!workspaceId || tab?.hidden || !agent) {
      continue
    }
    const sessionId = tab?.native_id ?? session.id
    tabs.get(workspaceId)!.push({
      type: 'agent-session',
      id: tab?.tab_id ?? `agent-session:${sessionId}`,
      sessionId,
      agent,
      title: titleOf(session) ?? defaultAgentChatLabel(agent),
      isActive: false
    })
  }
  return { workspaces, tabs }
}

export async function listSessionTabs(ctx: RuntimeContext, worktree: string) {
  return (await listSessionInventory(ctx)).tabs.get(worktree) ?? []
}

export async function closeSessionTab(ctx: RuntimeContext, nativeId: string): Promise<void> {
  const { session } = await openChat(ctx, nativeId)
  setChatHidden(ctx, session, true)
  publishTabsChanged(ctx)
}

export async function reveal(ctx: RuntimeContext, sessionId: string) {
  const { session } = await openChat(ctx, sessionId)
  const agent = nativeAgent(session.harness)
  const workspaceId = (await resolveSessionWorkspace(ctx, session.cwd, session.id))?.id
  if (!workspaceId || !agent) {
    throw new RuntimeError(
      'agent_session_workspace_removed',
      'This chat cannot be opened in its original workspace.'
    )
  }
  setChatHidden(ctx, session, false)
  publishTabsChanged(ctx)
  return { ok: true, sessionId, workspaceId, agent, readable: true }
}

function statusOf(
  session: Session,
  sessionId: string,
  workspaceId: string
): AgentSessionStatusSummary {
  const { summary } = session
  const pending = summary.pendingQuestions[0]?.questions[0]
  return {
    sessionId,
    workspaceId,
    agent: nativeAgent(session.harness)!,
    status: pending
      ? 'attention'
      : summary.running || summary.queued
        ? 'working'
        : summary.lastTurn
          ? 'idle'
          : null,
    latestPrompt: '',
    updatedAt: Date.parse(summary.lastActivityAt),
    ...(pending
      ? {
          attentionAsksOnlyQuestions: true,
          awaitsBlockingQuestion: { text: pending.prompt.slice(0, 256) }
        }
      : {}),
    conversationName: titleOf(session),
    model: session.config.model ?? undefined,
    permissionMode:
      session.harness === 'pi' ? 'full-access' : permissionChoice(session.config.permissionMode),
    keepRunningOnClose: true
  }
}

export async function watchSessionTabs(
  ctx: RuntimeContext,
  emit?: (value: AgentSessionStatusEvent) => void
) {
  const existing = new Map<string, Session>()
  const known = new Map<string, AgentSessionStatusSummary>()
  let workspaceBySession: Map<string, string> | undefined
  const stream = ctx.agent.sessions.watch({ signal: ctx.signal })
  try {
    for await (const update of stream) {
      if (ctx.signal.aborted || update.kind === 'end') {
        break
      }
      // Until its first `synced` the watch lists what exists, from the start again after a lost connection.
      if (!workspaceBySession) {
        if (update.kind === 'session') {
          existing.set(update.session.id, update.session)
        } else if (update.kind === 'sessionDeleted') {
          existing.delete(update.sessionId)
        } else if (update.kind === 'connection' && update.state === 'reconnecting') {
          existing.clear()
        } else if (update.kind === 'synced') {
          const current = await inventory(ctx, [...existing.values()])
          workspaceBySession = current.workspaceBySession
          const aliases = sessionTabs(ctx)
          for (const session of current.sessions) {
            const workspaceId = workspaceBySession.get(session.id)
            if (workspaceId) {
              known.set(
                session.id,
                statusOf(session, aliases.get(session.id)?.native_id ?? session.id, workspaceId)
              )
            }
          }
          emit?.({ type: 'snapshot', sessions: [...known.values()] })
        }
        continue
      }
      if (update.kind === 'sessionDeleted' && update.agentId === ctx.agentId) {
        const prior = known.get(update.sessionId)
        if (prior) {
          known.delete(update.sessionId)
          emit?.({ type: 'removed', sessionIds: [prior.sessionId] })
          publishTabsChanged(ctx)
        }
      }
      if (
        update.kind !== 'session' ||
        !belongs(ctx, update.session) ||
        !nativeAgent(update.session.harness, ctx.clientCapabilities)
      ) {
        continue
      }
      const { session } = update
      const prior = known.get(session.id)
      if (!workspaceBySession.has(session.id)) {
        const workspace = await resolveSessionWorkspace(ctx, session.cwd, session.id)
        if (workspace) {
          workspaceBySession.set(session.id, workspace.id)
        }
      }
      const workspaceId = workspaceBySession.get(session.id)
      if (!workspaceId) {
        continue
      }
      const sessionId = sessionTabs(ctx).get(session.id)?.native_id ?? session.id
      if (prior && prior.sessionId !== sessionId) {
        emit?.({ type: 'removed', sessionIds: [prior.sessionId] })
      }
      const status = statusOf(session, sessionId, workspaceId)
      known.set(session.id, status)
      emit?.({ type: 'status', session: status })
      if (
        !prior ||
        prior.conversationName !== status.conversationName ||
        prior.sessionId !== sessionId ||
        prior.agent !== status.agent
      ) {
        publishTabsChanged(ctx)
      }
    }
  } finally {
    stream.close()
  }
  if (!ctx.signal.aborted) {
    emit?.({ type: 'end' })
  }
}
