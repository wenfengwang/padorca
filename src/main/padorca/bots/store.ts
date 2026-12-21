import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { newMessageId, type Session } from '@paddockai/server'
import { createOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { BotSchema, type Bot } from '../../../shared/bot-types'
import { withBotHome } from '../../../shared/bots/bot-home-of'
import { RuntimeError, type RuntimeContext } from '../context'
import { scope } from '../workspace/sandbox'

export function initBotStore(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_bots (
    scope TEXT NOT NULL, id TEXT NOT NULL, name_key TEXT NOT NULL, record TEXT,
    native_id TEXT NOT NULL, kickoff_id TEXT NOT NULL,
    PRIMARY KEY (scope, id), UNIQUE (scope, name_key), UNIQUE (scope, native_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS padorca_tabs_session ON padorca_session_tabs(session_id);
  CREATE INDEX IF NOT EXISTS padorca_tabs_pending ON padorca_session_tabs(external_id) WHERE session_id IS NULL;`)
}

export function listBots(ctx: RuntimeContext): Bot[] {
  return ctx.db
    .prepare('SELECT record FROM padorca_bots WHERE scope=? AND record IS NOT NULL ORDER BY rowid')
    .all(scope(ctx))
    .map(({ record }) => BotSchema.parse(JSON.parse(String(record))))
}

export async function insertBot(
  ctx: RuntimeContext,
  draft: Pick<Bot, 'id' | 'name'>,
  allocate: () => Promise<Bot>
): Promise<Bot> {
  const owner = scope(ctx)
  const result = ctx.db
    .prepare(`INSERT INTO padorca_bots(scope,id,name_key,native_id,kickoff_id)
      VALUES (?,?,?,?,?) ON CONFLICT(scope,name_key) DO NOTHING`)
    .run(owner, draft.id, draft.name.toLowerCase(), createOrcaSessionId(randomUUID), newMessageId())
  if (!result.changes) {
    throw new RuntimeError('bot_name_taken', 'bot_name_taken')
  }
  try {
    const bot = await allocate()
    ctx.db
      .prepare('UPDATE padorca_bots SET record=? WHERE scope=? AND id=?')
      .run(JSON.stringify(bot), owner, draft.id)
    return bot
  } catch (error) {
    ctx.db
      .prepare('DELETE FROM padorca_bots WHERE scope=? AND id=? AND record IS NULL')
      .run(owner, draft.id)
    throw error
  }
}

export function readBot(ctx: RuntimeContext, id: string) {
  const row = ctx.db
    .prepare(
      'SELECT record, native_id, kickoff_id FROM padorca_bots WHERE scope=? AND id=? AND record IS NOT NULL'
    )
    .get(scope(ctx), id)
  if (!row) {
    throw new RuntimeError('bot_not_found', 'bot_not_found')
  }
  return {
    bot: BotSchema.parse(JSON.parse(String(row.record))),
    nativeId: String(row.native_id),
    kickoffId: String(row.kickoff_id)
  }
}

export function bindHome(
  ctx: RuntimeContext,
  bot: Bot,
  nativeId: string,
  session: Session,
  bind: (session: Session) => void
): Bot {
  const started = Date.parse(session.createdAt)
  const next = {
    ...bot,
    ...withBotHome(bot, 'owner', { sessionId: nativeId, agent: bot.agent }, started),
    updatedAt: Date.now()
  }
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    bind(session)
    const saved = ctx.db
      .prepare(`UPDATE padorca_bots SET record=?
      WHERE scope=? AND id=? AND native_id=?`)
      .run(JSON.stringify(next), scope(ctx), bot.id, nativeId)
    if (!saved.changes) {
      throw new RuntimeError('bot_not_found', 'bot_not_found')
    }
    ctx.db.exec('COMMIT')
    return next
  } catch (error) {
    ctx.db.exec('ROLLBACK')
    throw error
  }
}

// Only our reservation owns a session. Ordinary SDK sessions can share its agent, cwd and title.
export function botSession(ctx: RuntimeContext, session: Session) {
  const owner = scope(ctx)
  const row = ctx.db
    .prepare(`SELECT b.scope, b.native_id, b.kickoff_id, b.record, t.session_id, t.external_id
    FROM padorca_session_tabs t JOIN padorca_bots b USING(scope,native_id)
    WHERE t.session_id=? OR (t.session_id IS NULL AND t.external_id=?)`)
    .get(session.id, session.externalId ?? null)
  if (!row) {
    return null
  }
  if (
    row.scope !== owner ||
    row.session_id !== session.id ||
    row.external_id !== session.externalId
  ) {
    return false
  }
  const bot = BotSchema.parse(JSON.parse(String(row.record)))
  if (
    bot.chatSessionId !== row.native_id ||
    session.cwd !== `.orca/bots/${bot.folder}` ||
    session.harness !== (bot.agent === 'claude' ? 'claude-code' : bot.agent)
  ) {
    return false
  }
  return { bot, nativeId: bot.chatSessionId, kickoffId: String(row.kickoff_id) }
}
