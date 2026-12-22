import { randomUUID } from 'node:crypto'
import { relativePath, scope } from '../workspace/sandbox'
import type { DatabaseSync } from 'node:sqlite'
import type { Session, SessionHandle, SessionSnapshot } from '@paddockai/server'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY } from '../../../shared/agent-session/capabilities/agent-session-runtime-capabilities'
import {
  PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY,
  STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY
} from '../../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import { AGENT_SESSION_WRITE_NOTICE_COPY } from '../../../shared/agent-session/failures/agent-session-write-notice-copy'
import { botSession, initBotStore } from '../bots/store'
import { RuntimeError, type RuntimeContext } from '../context'

export function initSessions(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_removed_worktree_sessions (
    projectId TEXT NOT NULL, agentId TEXT NOT NULL, sessionId TEXT NOT NULL, cwd TEXT NOT NULL,
    PRIMARY KEY (projectId, agentId, sessionId)
  );
  CREATE TABLE IF NOT EXISTS padorca_session_tabs (
    scope TEXT NOT NULL, native_id TEXT NOT NULL, tab_id TEXT NOT NULL,
    session_id TEXT, external_id TEXT, fingerprint TEXT, hidden INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, native_id), UNIQUE (scope, session_id), UNIQUE (scope, tab_id)
  )`)
  initBotStore(db)
}

export function unsupported(): never {
  throw new RuntimeError('method_not_supported', AGENT_SESSION_WRITE_NOTICE_COPY.notAvailable)
}

export function unavailable(): never {
  throw new RuntimeError('agent_session_identity_required', 'Chat not found on this host.')
}

export function conflict(): never {
  throw new RuntimeError(
    'agent_session_operation_conflict',
    'The chat operation no longer matches.'
  )
}

export function asUser(ctx: RuntimeContext) {
  return { signal: ctx.signal, author: { id: ctx.userId } }
}

const chatAgents = [
  { harness: 'claude-code', agent: 'claude', requires: [] },
  { harness: 'codex', agent: 'codex', requires: [] },
  {
    harness: 'pi',
    agent: 'pi',
    requires: [
      STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
      STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
      PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY
    ]
  }
] as const

function readable(
  entry: (typeof chatAgents)[number],
  client: RuntimeContext['clientCapabilities']
) {
  return !client || entry.requires.every((capability) => client.includes(capability))
}

export function nativeAgent(harness: string, client?: RuntimeContext['clientCapabilities']) {
  const entry = chatAgents.find((item) => item.harness === harness)
  return entry && readable(entry, client) ? entry.agent : null
}

export function sessionHarness(agent: string, client: RuntimeContext['clientCapabilities']) {
  const entry = chatAgents.find((item) => item.agent === agent)
  return entry && readable(entry, client) ? entry.harness : unsupported()
}

export function belongs(ctx: RuntimeContext, session: Session): boolean {
  return onAgent(ctx, session) && botSession(ctx, session) !== false
}

export function onAgent(ctx: RuntimeContext, session: Session): boolean {
  if (ctx.agent.id !== ctx.agentId || session.agentId !== ctx.agentId || session.deleted) {
    return false
  }
  try {
    relativePath(session.cwd ?? '.', true)
    return true
  } catch (error) {
    if (error instanceof RuntimeError && error.code === 'invalid_params') {
      return false
    }
    throw error
  }
}

export function checked<T extends Session>(ctx: RuntimeContext, session: T, opened: Session): T {
  if (
    !belongs(ctx, session) ||
    session.id !== opened.id ||
    session.harness !== opened.harness ||
    session.cwd !== opened.cwd
  ) {
    unavailable()
  }
  return session
}

const tabSchema = lazyZodSchema(() =>
  z.object({
    native_id: z.string(),
    tab_id: z.string(),
    session_id: z.string(),
    hidden: z.number()
  })
)

export function sessionTabs(ctx: RuntimeContext): Map<string, z.infer<typeof tabSchema>> {
  const rows = ctx.db
    .prepare(
      'SELECT native_id, tab_id, session_id, hidden FROM padorca_session_tabs WHERE scope = ? AND session_id IS NOT NULL'
    )
    .all(scope(ctx))
  return new Map(
    rows.map((row) => {
      const tab = tabSchema.parse(row)
      return [tab.session_id, tab]
    })
  )
}

// The renderer reserves its chat id before the server assigns a Paddock session id.
export function reserveChat(
  ctx: RuntimeContext,
  nativeId: string,
  tabId: string,
  fingerprint: string,
  replayOnly = false
) {
  if (nativeId.startsWith('ses_') || ctx.agent.id !== ctx.agentId) {
    conflict()
  }
  const key = scope(ctx)
  const created =
    !replayOnly &&
    ctx.db
      .prepare(`INSERT INTO padorca_session_tabs
    (scope, native_id, tab_id, external_id, fingerprint) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING`)
      .run(key, nativeId, tabId, `padorca:${randomUUID()}`, fingerprint)
  const row = ctx.db
    .prepare(`SELECT external_id, fingerprint, session_id FROM padorca_session_tabs
    WHERE scope = ? AND native_id = ?`)
    .get(key, nativeId)
  if (!row || row.fingerprint !== fingerprint || typeof row.external_id !== 'string') {
    conflict()
  }
  return {
    externalId: row.external_id,
    retry: !created || !created.changes,
    sessionId: typeof row.session_id === 'string' ? row.session_id : null,
    bind(session: Session) {
      if (!onAgent(ctx, session) || session.externalId !== row.external_id) {
        unavailable()
      }
      const bound = ctx.db
        .prepare(`UPDATE padorca_session_tabs SET session_id = ?
        WHERE scope = ? AND native_id = ? AND (session_id IS NULL OR session_id = ?)`)
        .run(session.id, key, nativeId, session.id)
      if (!bound.changes) {
        conflict()
      }
    }
  }
}

export function setChatHidden(ctx: RuntimeContext, session: Session, hidden: boolean): void {
  if (!belongs(ctx, session)) {
    unavailable()
  }
  ctx.db
    .prepare(`INSERT INTO padorca_session_tabs (scope, native_id, tab_id, session_id, hidden)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, session_id) DO UPDATE SET hidden = excluded.hidden`)
    .run(scope(ctx), session.id, `agent-session:${session.id}`, session.id, Number(hidden))
}

export type OpenChat = { nativeId: string; handle: SessionHandle; session: Session }

export async function openChat(ctx: RuntimeContext, nativeId: string): Promise<OpenChat> {
  const row = ctx.db
    .prepare(`SELECT session_id FROM padorca_session_tabs
    WHERE scope = ? AND native_id = ?`)
    .get(scope(ctx), nativeId)
  const id = row ? row.session_id : nativeId
  if (typeof id !== 'string' || !/^ses_[A-Za-z0-9_-]+$/.test(id)) {
    unavailable()
  }
  const handle = ctx.paddock.session(id)
  const session = await handle.get({ signal: ctx.signal })
  if (
    !onAgent(ctx, session) ||
    session.id !== id ||
    !nativeAgent(session.harness, ctx.clientCapabilities)
  ) {
    unavailable()
  }
  const home = botSession(ctx, session)
  if (home === false || (home && home.nativeId !== nativeId)) {
    unavailable()
  }
  return { nativeId, handle, session }
}

export function canSetPermission(ctx: RuntimeContext, nativeId: string, session: Session): boolean {
  return (
    session.harness !== 'pi' &&
    !!session.externalId &&
    !!ctx.db
      .prepare(`SELECT 1 FROM padorca_session_tabs
        WHERE scope = ? AND native_id = ? AND session_id = ? AND external_id = ?`)
      .get(scope(ctx), nativeId, session.id, session.externalId)
  )
}

export async function snapshot(ctx: RuntimeContext, chat: OpenChat): Promise<SessionSnapshot> {
  const view = await chat.handle.view({ turns: 20 }, { signal: ctx.signal })
  return checked(ctx, view, chat.session)
}
