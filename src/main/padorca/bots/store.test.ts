import { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import { expect, onTestFinished, test } from 'vitest'
import { botFirstKickoff } from '../../../shared/bots/bot-import'
import { newBotRecord } from '../../bots/bot-new-record'
import type { RuntimeContext } from '../context'
import { initSessions, reserveChat } from '../sessions/access'
import { history } from '../sessions/history'
import { bindHome, insertBot, listBots, readBot } from './store'

function context(fetch: typeof globalThis.fetch = async () => Response.error()): RuntimeContext {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  initSessions(db)
  const paddock = new Paddock({
    baseUrl: 'https://paddock.invalid',
    credential: 'synthetic',
    maxRetries: 0,
    fetch
  })
  return {
    userId: 'owner',
    projectId: 'project',
    agentId: 'agt_host',
    agent: paddock.agent('agt_host'),
    paddock,
    db,
    signal: new AbortController().signal,
    authorize: async () => {}
  }
}

function addBot(ctx: RuntimeContext, name: string) {
  const draft = newBotRecord({ name, agent: 'codex' }, Date.parse('2026-01-01T00:00:00Z'))
  return insertBot(ctx, draft, async () => ({
    ...draft,
    folder: 'owl',
    folderWorkspaceId: draft.id
  }))
}

test('a private Home is never readable by raw SDK id and only its reserved owner input is a kickoff', async () => {
  const owner = context(async (url) => {
    const path = new URL(String(url)).pathname
    const session = path.includes('/ses_plain')
      ? { ...home, id: 'ses_plain', externalId: null }
      : home
    return Response.json(
      path.endsWith('/view')
        ? { ...session, queue: [input], turns: [], items: [], nextCursor: null, cursor: 'current' }
        : session
    )
  })
  const other = { ...owner, userId: 'other' }
  const bot = await addBot(owner, 'Owl')
  const { nativeId, kickoffId } = readBot(owner, bot.id)
  const reservation = reserveChat(owner, nativeId, 'tab', `bot:${bot.id}`)
  const createdAt = '2026-01-01T00:00:00Z'
  const home = {
    id: 'ses_home',
    agentId: 'agt_host',
    externalId: reservation.externalId,
    harness: 'codex',
    cwd: '.orca/bots/owl',
    metadata: { title: 'Home' },
    createdAt,
    deleted: false,
    summary: { running: false, queued: 1, lastTurn: null, pendingQuestions: [] }
  }
  const input = {
    kind: 'input',
    id: kickoffId,
    threadId: 'main',
    turnId: null,
    at: { recordedAt: createdAt, occurredAt: null },
    position: 'a',
    state: 'queued',
    actor: { kind: 'user', id: 'owner', name: 'Owner' },
    attachments: [],
    message: {
      kind: 'user.text',
      text: botFirstKickoff(bot),
      metadata: { padorcaOrigin: 'bot-created' }
    }
  }
  async function origins(ctx: RuntimeContext, sessionId: string) {
    const { page } = await history(ctx, { sessionId, direction: 'tail' })
    return page.items.map(({ body }) => (body.kind === 'message' ? body.origin : body.kind))
  }

  const denied = { code: 'agent_session_identity_required' }
  await expect(origins(other, home.id)).rejects.toMatchObject(denied)
  const session = await owner.paddock.session(home.id).get()
  bindHome(owner, bot, nativeId, session, reservation.bind)
  await expect(origins(other, home.id)).rejects.toMatchObject(denied)
  await expect(origins(owner, home.id)).rejects.toMatchObject(denied)
  expect(await origins(owner, nativeId)).toEqual(['bot-created'])
  expect(await origins(owner, 'ses_plain')).toEqual([undefined])
  expect(await origins(other, 'ses_plain')).toEqual([undefined])
  input.actor.id = 'other'
  expect(await origins(owner, nativeId)).toEqual([undefined])
  input.actor.id = 'owner'
  input.id = 'msg_copy'
  expect(await origins(owner, nativeId)).toEqual([undefined])
})

test('concurrent case-insensitive name reservations leave one Home', async () => {
  const ctx = context()
  const results = await Promise.allSettled([addBot(ctx, 'Owl'), addBot(ctx, 'owl')])
  expect(results).toMatchObject([
    { status: 'fulfilled' },
    { status: 'rejected', reason: { code: 'bot_name_taken' } }
  ])
  expect(listBots(ctx).map(({ name }) => name)).toEqual(['Owl'])
})
