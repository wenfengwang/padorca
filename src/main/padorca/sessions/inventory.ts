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
  const workspace = await resolveSessionWorkspace(ctx, session.cwd)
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

async function inventory(ctx: RuntimeContext) {
  const query = ctx.agent.sessions.list({ limit: 200 }, { signal: ctx.signal })
  const { watchCursor } = await query
  const sessions = (await query.all()).filter(
    (session) => belongs(ctx, session) && nativeAgent(session.harness, ctx.clientCapabilities)
  )
  const workspaces = await listWorkspaces(ctx, sessions.map(cwd))
  const workspaceByPath = new Map(workspaces.map((workspace) => [workspace.cwd, workspace.id]))
  return { sessions, workspaces, workspaceByPath, watchCursor }
}

export async function listSessionInventory(ctx: RuntimeContext) {
  const { sessions, workspaces, workspaceByPath } = await inventory(ctx)
  const existing = sessionTabs(ctx)
  const tabs = new Map<string, RuntimeMobileSessionAgentTab[]>(workspaces.map(({ id }) => [id, []]))
  for (const session of sessions) {
    const workspaceId = workspaceByPath.get(cwd(session))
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
  const workspaceId = (await resolveSessionWorkspace(ctx, session.cwd))?.id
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
  const { sessions, workspaceByPath, watchCursor } = await inventory(ctx)
  const known = new Map<string, AgentSessionStatusSummary>()
  const aliases = sessionTabs(ctx)
  for (const session of sessions) {
    const workspaceId = workspaceByPath.get(cwd(session))
    if (workspaceId) {
      known.set(
        session.id,
        statusOf(session, aliases.get(session.id)?.native_id ?? session.id, workspaceId)
      )
    }
  }
  emit?.({ type: 'snapshot', sessions: [...known.values()] })
  const stream = ctx.agent.sessions.watch({ since: watchCursor, signal: ctx.signal })
  try {
    for await (const update of stream) {
      if (ctx.signal.aborted || update.kind === 'end') {
        break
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
      if (!workspaceByPath.has(cwd(session))) {
        const workspace = await resolveSessionWorkspace(ctx, session.cwd)
        if (workspace) {
          workspaceByPath.set(workspace.cwd, workspace.id)
        }
      }
      const workspaceId = workspaceByPath.get(cwd(session))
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
