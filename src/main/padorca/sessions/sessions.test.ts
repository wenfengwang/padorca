import { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import { afterEach, expect, test, vi } from 'vitest'
import { structuredAgentSessionCreateParams } from '../../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import { structuredAgentSessionPayloadFingerprint } from '../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import {
  structuredAgentSessionMessageSendMutation,
  structuredAgentSessionSendBody
} from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import {
  EMPTY_STRUCTURED_AGENT_SESSION,
  reduceStructuredAgentSession
} from '../../../shared/agent-session/view/live-read/structured-agent-session-reducer'
import { WEB_RUNTIME_CLIENT_CAPABILITIES } from '../../../shared/remote-runtime/protocol/web-runtime-client-capabilities'
import type { RuntimeContext } from '../context'
import { reserveChat } from './access'
import { history, subscribe } from './history'
import { initSessions, listSessionInventory, sessionCalls } from './index'

vi.mock('../workspace', () => {
  const workspace = { id: 'fixture-tree', cwd: 'project/feature' }
  return {
    resolveWorkspace: async () => workspace,
    resolveSessionWorkspace: async () => workspace,
    listWorkspaces: async () => [workspace]
  }
})

const at = { recordedAt: '2026-01-01T00:00:00Z', occurredAt: null }
const session = {
  id: 'ses_existing',
  agentId: 'agt_host',
  harness: 'claude-code',
  deleted: false,
  cwd: 'project/feature',
  metadata: { title: 'Project', privateNotes: 'secret' },
  config: { model: 'model', env: { key: 'secret' } },
  createdAt: at.recordedAt,
  summary: {
    running: false,
    lastTurn: null,
    pendingQuestions: [],
    queued: 0,
    lastActivityAt: at.recordedAt
  }
}
const snapshot = {
  ...session,
  turns: [],
  queue: [],
  items: [],
  cursor: 'current',
  nextCursor: null
}
const input = {
  kind: 'input',
  id: 'msg_existing',
  threadId: 'main',
  turnId: null,
  position: 'b',
  at,
  state: 'queued',
  actor: { kind: 'user', id: 'reader', name: 'Reader' },
  attachments: [],
  message: { kind: 'user.text', text: 'hello', metadata: {} }
}
const body = structuredAgentSessionSendBody('hello', [])
const databases: DatabaseSync[] = []

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close()
  }
})

function context(fetch: typeof globalThis.fetch): RuntimeContext {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  initSessions(db)
  const paddock = new Paddock({
    baseUrl: 'https://paddock.invalid',
    credential: 'synthetic',
    maxRetries: 0,
    fetch
  })
  return {
    userId: 'reader',
    projectId: 'project',
    agentId: session.agentId,
    agent: paddock.agent(session.agentId),
    clientCapabilities: WEB_RUNTIME_CLIENT_CAPABILITIES,
    paddock,
    db,
    signal: new AbortController().signal,
    authorize: async () => {}
  }
}

test('a session id, a list row and a watch snapshot cannot cross the selected agent', async () => {
  const foreign = { ...snapshot, id: 'ses_foreign', agentId: 'agt_elsewhere' }
  const writes: string[] = []
  const ctx = context(async (url, request) => {
    const path = new URL(String(url)).pathname
    if (request?.method === 'POST') {
      writes.push(path)
    }
    if (path.endsWith('/sessions')) {
      return Response.json({ data: [session, foreign], nextCursor: null, watchCursor: 'first' })
    }
    if (path.endsWith('/watch')) {
      return events([['snapshot', { session: { ...foreign, id: session.id } }]])
    }
    return Response.json(path.endsWith(session.id) ? session : foreign)
  })
  const tabs = (await listSessionInventory(ctx)).tabs.get('fixture-tree')
  expect(tabs?.map((tab) => tab.sessionId)).toEqual(['ses_existing'])
  expect(JSON.stringify(tabs)).not.toContain('secret')
  const mutation = structuredAgentSessionMessageSendMutation({
    sessionId: foreign.id,
    clientOperationId: 'send-id',
    expectedRuntimeFence: 1,
    body
  })
  await expect(sessionCalls['agentSession.send']!(ctx, mutation)).rejects.toMatchObject({
    code: 'agent_session_identity_required'
  })
  await expect(history(ctx, { sessionId: session.id, direction: 'tail' })).rejects.toMatchObject({
    code: 'agent_session_identity_required'
  })
  const frames: unknown[] = []
  await expect(subscribe(ctx, session.id, (event) => frames.push(event))).rejects.toMatchObject({
    code: 'agent_session_identity_required'
  })
  expect(frames).toEqual([])
  expect(writes).toEqual([])
})

test('a client without Pi dialogs cannot create or read a Pi chat by id', async () => {
  const ctx = context(async (url) =>
    Response.json(
      new URL(String(url)).pathname.endsWith('/harnesses')
        ? { harnesses: [{ harness: 'pi' }] }
        : { ...snapshot, harness: 'pi' }
    )
  )
  ctx.clientCapabilities = [
    'agent-session.structured.v1',
    'agent-session.structured.registered-agents.v1'
  ]
  const params = structuredAgentSessionCreateParams({
    sessionId: 'native-id',
    worktree: 'id:fixture-tree',
    agent: 'pi',
    randomUuid: () => 'd2ff76b6-b19a-4abd-9096-e756bb9a22a9'
  })
  await expect(sessionCalls['agentSession.create']!(ctx, params)).rejects.toMatchObject({
    code: 'method_not_supported'
  })
  await expect(history(ctx, { sessionId: session.id, direction: 'tail' })).rejects.toMatchObject({
    code: 'agent_session_identity_required'
  })
})

test.each([
  {
    agent: 'claude',
    harness: 'claude-code',
    model: undefined,
    mode: undefined,
    expected: 'workspace'
  },
  { agent: 'codex', harness: 'codex', model: undefined, mode: 'own', expected: 'workspace' },
  { agent: 'claude', harness: 'claude-code', model: 'model', mode: 'auto', expected: 'auto' },
  { agent: 'codex', harness: 'codex', model: 'model', mode: 'full-access', expected: 'bypass' },
  { agent: 'pi', harness: 'pi', model: 'model', mode: undefined, expected: 'bypass' }
] as const)(
  '$agent ($expected): a lost reply preserves the opening and its authorization in the selected checkout',
  async ({ agent, harness, model, mode, expected }) => {
    const writes: unknown[] = []
    let created: (typeof session & { externalId: string }) | undefined
    let queued = input
    const ctx = context(async (url, request) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/harnesses')) {
        return Response.json({ harnesses: [{ harness }] })
      }
      if (request?.method === 'POST') {
        const data = JSON.parse(String(request.body))
        const author = JSON.parse(new Headers(request.headers).get('Paddock-Author') ?? 'null')
        writes.push({
          cwd: data.cwd,
          user: author.id,
          text: data.message.text,
          harness: data.harness,
          model: data.config.model,
          permissionMode: data.config.permissionMode
        })
        created = {
          ...session,
          config: data.config,
          harness: data.harness,
          cwd: data.cwd,
          externalId: data.externalId
        }
        queued = {
          ...input,
          id: data.message.messageId,
          message: { ...input.message, ...data.message }
        }
        throw new Error('reply lost')
      }
      if (path.endsWith('/sessions')) {
        return Response.json({ data: [created], nextCursor: null, watchCursor: 'first' })
      }
      return Response.json(
        path.endsWith('/view') ? { ...snapshot, ...created, queue: [queued] } : created
      )
    })
    const params = (text: string) =>
      structuredAgentSessionCreateParams({
        sessionId: 'native-id',
        worktree: 'id:fixture-tree',
        agent,
        ...(mode ? { options: { permissionMode: mode } } : {}),
        randomUuid: () => 'd2ff76b6-b19a-4abd-9096-e756bb9a22a9',
        firstMessage: {
          clientMessageId: 'opening-id',
          ...(model ? { selection: { model } } : {}),
          body: structuredAgentSessionSendBody(text, [])
        }
      })
    const create = sessionCalls['agentSession.create']!
    await expect(create(ctx, params('hello'))).rejects.toThrow('reply lost')
    for (const result of await Promise.all([
      create(ctx, params('hello')),
      create(ctx, params('hello'))
    ])) {
      expect(result).toMatchObject({
        ok: true,
        replayed: true,
        value: {
          sessionId: 'native-id',
          firstMessage: { clientMessageId: 'opening-id', dispatchState: 'pending' }
        }
      })
    }
    await expect(create(ctx, params('changed'))).rejects.toMatchObject({
      code: 'agent_session_operation_conflict'
    })
    await expect(
      create(ctx, { ...params('hello'), author: { id: 'admin' } })
    ).rejects.toMatchObject({
      code: 'invalid_argument'
    })
    expect(writes).toEqual([
      {
        cwd: 'project/feature',
        user: 'reader',
        text: 'hello',
        harness,
        model,
        permissionMode: expected
      }
    ])
    await expect(
      history({ ...ctx, userId: 'other' }, { sessionId: 'native-id', direction: 'tail' })
    ).rejects.toMatchObject({ code: 'agent_session_identity_required' })
    const page = (await history(ctx, { sessionId: 'native-id', direction: 'tail' })).page
    expect(page.items.map((row) => row.itemId)).toEqual(['orca:opening-id'])
    expect(JSON.stringify(page)).not.toContain('secret')
  }
)

test('unsupported restrictions cannot fall through to an executable creation', async () => {
  const ctx = context(async () => {
    throw new Error('invalid choices must not reach the host')
  })
  for (const [agent, permissionMode] of [
    ['claude', 'ask'],
    ['claude', 'accept-edits'],
    ['codex', 'read-only'],
    ['codex', 'ask'],
    ['pi', 'own'],
    ['pi', 'auto'],
    ['claude', 'bypass']
  ] as const) {
    const params = structuredAgentSessionCreateParams({
      sessionId: 'native-id',
      agent,
      worktree: 'id:fixture-tree',
      options: { permissionMode },
      randomUuid: () => 'd2ff76b6-b19a-4abd-9096-e756bb9a22a9'
    })
    await expect(sessionCalls['agentSession.create']!(ctx, params)).rejects.toMatchObject({
      code: 'method_not_supported'
    })
  }
})

test('a permission change belongs to the idle chat creator, not any reader or pending turn', async () => {
  const writes: unknown[] = []
  let running = false
  let externalId = ''
  let permissionMode = 'workspace'
  const ctx = context(async (url, request) => {
    const path = new URL(String(url)).pathname
    if (request?.method === 'PATCH') {
      const patch = JSON.parse(String(request.body))
      const author = JSON.parse(new Headers(request.headers).get('Paddock-Author') ?? 'null')
      writes.push({ path, patch, author: author.id })
      permissionMode = patch.permissionMode
      return Response.json({ session: patch, merged: patch })
    }
    if (path.endsWith('/models')) {
      return Response.json({ data: [], nextCursor: null })
    }
    return Response.json({
      ...snapshot,
      externalId,
      summary: { ...session.summary, running },
      config: { ...session.config, permissionMode },
      live: { facts: { permissionMode: 'workspace' } }
    })
  })
  const reservation = reserveChat(ctx, 'native-id', 'tab', 'create')
  externalId = reservation.externalId
  reservation.bind(await ctx.paddock.session(session.id).get())
  const change = (owner: RuntimeContext, sessionId: string) => {
    const fields = { key: 'permissionMode', value: 'full-access' }
    return sessionCalls['agentSession.setOption']!(owner, {
      ...fields,
      envelope: {
        sessionId,
        expectedRuntimeFence: 1,
        clientOperationId: 'op',
        payloadFingerprint: structuredAgentSessionPayloadFingerprint({
          method: 'agentSession.setOption',
          sessionId,
          fields
        })
      }
    })
  }
  const other = { ...ctx, userId: 'other' }
  await expect(change(other, 'native-id')).rejects.toMatchObject({
    code: 'agent_session_identity_required'
  })
  await expect(change(other, session.id)).rejects.toMatchObject({ code: 'method_not_supported' })
  await expect(
    sessionCalls['agentSession.options']!(other, { sessionId: session.id })
  ).resolves.toMatchObject({
    current: { permissionMode: 'own', permissionModeReadOnly: true }
  })
  running = true
  await expect(change(ctx, 'native-id')).rejects.toMatchObject({
    code: 'agent_session_operation_conflict'
  })
  running = false
  await change(ctx, 'native-id')
  expect(writes).toEqual([
    {
      path: '/v1/sessions/ses_existing/config',
      patch: { permissionMode: 'bypass' },
      author: 'reader'
    }
  ])
  await expect(
    sessionCalls['agentSession.options']!(ctx, { sessionId: 'native-id' })
  ).resolves.toMatchObject({
    current: { permissionMode: 'full-access', reportedPermissionMode: 'own' }
  })
  await expect(
    sessionCalls['agentSession.send']!(
      ctx,
      structuredAgentSessionMessageSendMutation({
        sessionId: 'native-id',
        clientOperationId: 'send-id',
        expectedRuntimeFence: 1,
        body,
        options: { permissionMode: 'own' }
      })
    )
  ).rejects.toMatchObject({ code: 'method_not_supported' })
})

function events(frames: [string, unknown][]): Response {
  const chunks = frames.map(([kind, value]) => `event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`)
  return new Response(`${chunks.join('')}event: end\ndata: {"reason":"deleted"}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' }
  })
}

test('SDK queue placement, out-of-order tool and text revisions converge on the same page after reconnect', async () => {
  const turn = {
    id: 'turn-2',
    index: 2,
    position: 'c',
    threadId: 'main',
    state: 'running',
    startedAt: at
  }
  const accepted = { ...input, turnId: turn.id, state: 'accepted' }
  const text = {
    kind: 'text',
    id: 'text',
    threadId: 'main',
    turnId: turn.id,
    position: 'e',
    at,
    text: 'hel',
    state: 'streaming'
  }
  const tool = {
    kind: 'tool_call',
    id: 'tool',
    threadId: 'main',
    turnId: turn.id,
    position: 'd',
    at,
    state: 'running',
    rawName: 'Read',
    input: { path: 'src' }
  }
  const done = { ...tool, state: 'done', result: { output: 'result', isError: false } }
  const current = {
    ...snapshot,
    turns: [{ ...turn, items: [accepted, done, { ...text, text: 'hello' }] }],
    nextCursor: 'older'
  }
  const ctx = context(async (url) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/watch')) {
      return events([
        ['snapshot', { session: { ...snapshot, queue: [input], nextCursor: 'older' } }],
        ['item', { item: accepted }],
        ['turn', { turn }],
        ['item', { item: text }],
        ['delta', { itemId: 'text', append: 'lo' }],
        ['item', { item: tool }],
        ['item', { item: done }]
      ])
    }
    if (path.endsWith('/history')) {
      return Response.json({
        turns: [{ ...turn, id: 'turn-1', index: 1, position: 'a', items: [] }],
        items: [],
        nextCursor: null
      })
    }
    return Response.json(path.endsWith('/view') ? current : session)
  })
  let state = EMPTY_STRUCTURED_AGENT_SESSION
  await subscribe(ctx, session.id, (event) => {
    if (event.type !== 'end') {
      state = reduceStructuredAgentSession(state, { type: 'event', event })
    }
  })
  const page = (await history(ctx, { sessionId: session.id, direction: 'tail' })).page
  expect(state.items.map(({ itemId }) => itemId)).toEqual([
    'orca:msg_existing',
    'turn-2',
    'tool',
    'text'
  ])
  expect(state.items.map(({ itemId, sequence, body }) => ({ itemId, sequence, body }))).toEqual(
    page.items.map(({ itemId, sequence, body }) => ({ itemId, sequence, body }))
  )
  expect(state.items[2]?.body).toMatchObject({ state: 'completed', output: { head: 'result' } })
  expect(state.items[3]?.body).toMatchObject({ blocks: [{ text: 'hello' }] })
  expect(state.submissions).toMatchObject([{ dispatchState: 'accepted' }])
  const older = await history(ctx, {
    sessionId: session.id,
    direction: 'before',
    cursor: page.window.oldest!
  })
  expect(older.page.items.map(({ itemId }) => itemId)).toEqual(['turn-1'])
})

test('answers are limited to still-pending question options; stop never targets a newer turn', async () => {
  const question = {
    id: 'q',
    prompt: 'Choose',
    multiSelect: false,
    freeText: false,
    options: [{ id: 'a', label: 'A' }]
  }
  const pending = { id: 'ask', threadId: 'main', turnId: 'running', questions: [question] }
  const writes: unknown[] = []
  const ctx = context(async (url, request) => {
    if (request?.method !== 'POST') {
      return Response.json({
        ...session,
        summary: {
          ...session.summary,
          running: true,
          lastTurn: { id: 'running' },
          pendingQuestions: [pending]
        }
      })
    }
    const data = JSON.parse(String(request.body))
    writes.push({
      path: new URL(String(url)).pathname,
      answers: data.answers,
      author: JSON.parse(new Headers(request.headers).get('Paddock-Author') ?? 'null').id
    })
    return Response.json({ messageId: data.messageId, sessionId: session.id })
  })
  const mutation = (method: string, fields: Record<string, unknown>) => ({
    ...fields,
    envelope: {
      sessionId: session.id,
      expectedRuntimeFence: 1,
      clientOperationId: 'op',
      payloadFingerprint: structuredAgentSessionPayloadFingerprint({
        method,
        sessionId: session.id,
        fields
      })
    }
  })
  const answer = (id: string, option: string) =>
    sessionCalls['agentSession.respondToQuestion']!(
      ctx,
      mutation('agentSession.respondTo:question', {
        itemId: id,
        expectedRevision: 1,
        answers: [{ questionId: 'q', optionIds: [option] }]
      })
    )
  await expect(answer('expired', 'a')).rejects.toMatchObject({
    code: 'agent_session_operation_conflict'
  })
  await expect(answer('ask', 'bad')).rejects.toMatchObject({ code: 'invalid_argument' })
  await expect(
    sessionCalls['agentSession.respondToApproval']!(
      ctx,
      mutation('agentSession.respondTo:approval', {
        itemId: 'ask',
        expectedRevision: 1,
        optionId: 'a'
      })
    )
  ).rejects.toMatchObject({ code: 'method_not_supported' })
  await answer('ask', 'a')
  await expect(
    sessionCalls['agentSession.cancel']!(ctx, mutation('agentSession.cancel', { turnId: 'stale' }))
  ).resolves.toMatchObject({ value: { cancelled: false } })
  expect(writes).toEqual([
    {
      path: '/v1/sessions/ses_existing/questions/ask/answer',
      author: 'reader',
      answers: { q: { optionIds: ['a'] } }
    }
  ])
})
