import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { agentSessionAttachmentAppends } from '../../../shared/agent-session/agent-session-attachments'
import { readAttachmentBase64InRanges } from '../../../shared/agent-session/agent-session-attachment-paged-read'
import { nativeChatAttachmentPaths } from '../../../shared/native-chat/attachments/native-chat-text-attachment-references'
import { commitUpload, startUpload } from './attachments'
import { Paddock, type Attachment } from '@paddockai/server'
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
import { initSessions, listSessionInventory, sessionCalls, watchSessionTabs } from './index'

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
  id: 'msg_existing',
  threadId: 'main',
  turnId: null,
  position: 'b',
  at,
  state: 'queued',
  actor: { kind: 'user', id: 'reader', name: 'Reader' },
  message: { id: 'msg_existing', kind: 'user.text', text: 'hello', metadata: {} }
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
      return Response.json({ data: [session, foreign], nextCursor: null })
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
        const { messageId: id, ...message } = data.message
        queued = { ...input, id, message: { ...input.message, ...message, id } }
        throw new Error('reply lost')
      }
      if (path.endsWith('/sessions')) {
        return Response.json({ data: [created], nextCursor: null })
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

async function upload(ctx: RuntimeContext, sessionId: string, name: string, data: Buffer) {
  const upload = await startUpload(ctx, { sessionId, name, byteLength: data.length })
  for (const chunk of agentSessionAttachmentAppends(data.toString('base64'))) {
    await sessionCalls['agentSessionAttachment.uploadAppend']!(ctx, { ...upload, ...chunk })
  }
  return (await commitUpload(ctx, upload)).path
}

test('openings and follow-ups round-trip only SDK attachment bytes, even on retry', async () => {
  const files = new Map<string, Buffer>()
  const queue: unknown[] = []
  const writes: unknown[] = []
  let externalId = ''
  const ctx = context(async (url, request) => {
    const path = decodeURIComponent(new URL(String(url)).pathname)
    if (path.endsWith('/harnesses')) {
      return Response.json({ harnesses: [{ harness: 'claude-code' }] })
    }
    if (request?.method === 'PUT') {
      const name = path.slice(path.lastIndexOf('/') + 1)
      const bytes = Buffer.from(await new Request(url, request).arrayBuffer())
      files.set(path.replace(/^.*(?=\/messages\/)/, `/v1/sessions/${session.id}`), bytes)
      const mediaType = new Headers(request.headers).get('Content-Type')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return Response.json({ name, mediaType, size: bytes.length, sha256 })
    }
    if (request?.method === 'POST') {
      const data = JSON.parse(String(request.body))
      const { messageId: id, text, metadata, attachments: written = [] } = data.message
      externalId ||= data.externalId
      const attachments: Attachment[] = written.map((file: Attachment) => ({
        ...file,
        path: '/private/server/file'
      }))
      writes.push([
        path,
        text,
        ...attachments.map((file) => [file.name, file.mediaType, file.size])
      ])
      queue.push({
        ...input,
        id,
        position: String(queue.length),
        message: { ...input.message, id, text, metadata, attachments }
      })
      return Response.json({
        created: true,
        session: { ...session, externalId },
        sessionId: session.id,
        messageId: id
      })
    }
    const file = files.get(path)
    if (file) {
      const range = new Headers(request?.headers).get('Range')
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
      if (!match) {
        throw new Error('Expected range')
      }
      const start = Number(match[1])
      const end = Number(match[2])
      return new Response(new Uint8Array(file.subarray(start, end + 1)), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${file.length}` }
      })
    }
    return Response.json({ ...snapshot, externalId, queue })
  })
  const sessionId = 'native-attachments'
  const first = await upload(ctx, sessionId, 'a b.bin', Buffer.from([255, 0, 1]))
  const second = await upload(ctx, sessionId, 'a b.bin', Buffer.from([128, 0]))
  const opening = structuredAgentSessionCreateParams({
    sessionId,
    worktree: 'id:fixture-tree',
    agent: 'claude',
    randomUuid: () => 'd2ff76b6-b19a-4abd-9096-e756bb9a22a9',
    firstMessage: {
      clientMessageId: 'first',
      body: structuredAgentSessionSendBody(`inspect @"${first}" @"${second}" @"${first}"`, [])
    }
  })
  const create = sessionCalls['agentSession.create']!
  await create(ctx, opening)
  await expect(create(ctx, opening)).resolves.toMatchObject({ replayed: true })
  const image = Buffer.alloc(450_000, 255)
  image.set([137, 80, 78, 71, 13, 10, 26, 10])
  const imagePath = await upload(ctx, sessionId, 'sample.png', image)
  const follow = structuredAgentSessionMessageSendMutation({
    sessionId,
    clientOperationId: 'second',
    expectedRuntimeFence: 1,
    body: structuredAgentSessionSendBody('', [{ path: imagePath, previewUri: '' }])
  })
  const send = sessionCalls['agentSession.send']!
  await expect(send(ctx, follow)).resolves.toMatchObject({ ok: true })
  await expect(send(ctx, follow)).resolves.toMatchObject({ replayed: true })
  expect(writes).toEqual([
    [
      '/v1/agents/agt_host/sessions',
      'inspect',
      ['a b.bin', 'application/octet-stream', 3],
      ['2-a b.bin', 'application/octet-stream', 2]
    ],
    ['/v1/sessions/ses_existing/messages', '', ['sample.png', 'image/png', 450_000]]
  ])
  const page = (await history(ctx, { sessionId, direction: 'tail' })).page
  expect(JSON.stringify(page)).not.toContain('/private/server/file')
  const blocks = page.items.flatMap(({ body }) => (body.kind === 'message' ? body.blocks : []))
  const paths = blocks.flatMap((block) =>
    block.type === 'text'
      ? nativeChatAttachmentPaths(block.text)
      : block.type === 'image-ref' && block.path
        ? [block.path]
        : []
  )
  expect(paths).toHaveLength(3)
  const chunk = sessionCalls['agentSessionAttachment.readTextChunk']!
  const request = { path: paths[0], offset: 0, length: 3 }
  await expect(chunk(ctx, request)).resolves.toMatchObject({ contentBase64: '/wAB', eof: true })
  await expect(chunk(ctx, { ...request, path: paths[1] })).resolves.toMatchObject({
    contentBase64: 'gAA='
  })
  await expect(chunk({ ...ctx, userId: 'other' }, request)).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(chunk(ctx, { ...request, path: first })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(chunk(ctx, { ...request, expectedSnapshot: '0'.repeat(64) })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(
    sessionCalls['agentSessionAttachment.read']!(ctx, { path: paths[2] })
  ).rejects.toMatchObject({ code: 'file_too_large' })
  const result = await readAttachmentBase64InRanges(
    (request) => chunk(ctx, request),
    paths[2]!,
    image.length,
    { concurrency: 2 }
  )
  expect(result === image.toString('base64')).toBe(true)
})

test('a chat upload is not a host file grant and commits only complete, owned, ordered bytes', async () => {
  const ctx = context(async () => {
    throw new Error('No file or chat access expected')
  })
  const start = { sessionId: 'draft', name: '../file.png', byteLength: 2 }
  await expect(
    startUpload(ctx, { ...start, byteLength: 20 * 1024 * 1024 + 1 })
  ).rejects.toMatchObject({ code: 'invalid_argument' })
  const ref = await startUpload(ctx, start)
  const append = sessionCalls['agentSessionAttachment.uploadAppend']!
  const part = { ...ref, offset: 0, contentBase64: 'AP8=' }
  for (const owner of [
    { ...ctx, userId: 'other' },
    { ...ctx, projectId: 'other' },
    { ...ctx, agentId: 'other', agent: ctx.paddock.agent('other') }
  ]) {
    await expect(append(owner, part)).rejects.toMatchObject({ code: 'invalid_argument' })
  }
  await expect(append(ctx, { ...part, offset: 1 })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(append(ctx, { ...part, contentBase64: 'AP+=' })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(commitUpload(ctx, ref)).rejects.toMatchObject({ code: 'invalid_argument' })
  await append(ctx, part)
  const { path } = await commitUpload(ctx, ref)
  const read = sessionCalls['agentSessionAttachment.read']!
  await expect(read(ctx, { path })).resolves.toMatchObject({
    content: 'AP8=',
    mimeType: 'image/png'
  })
  await expect(read(ctx, { path: '/etc/passwd' })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(read(ctx, { path: `${path}/../../file.png` })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await sessionCalls['agentSessionAttachment.uploadAbort']!(ctx, ref)
  await expect(read(ctx, { path })).rejects.toMatchObject({ code: 'invalid_argument' })
})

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
    id: 'text',
    threadId: 'main',
    turnId: turn.id,
    position: 'e',
    at,
    message: { id: 'text', kind: 'assistant.text', text: 'hel' },
    state: 'streaming'
  }
  const tool = {
    id: 'tool',
    threadId: 'main',
    turnId: turn.id,
    position: 'd',
    at,
    state: 'running',
    message: { id: 'tool', kind: 'assistant.tool_call', rawName: 'Read', input: { path: 'src' } }
  }
  const done = {
    ...tool,
    state: 'done',
    result: { message: { output: 'result', isError: false } }
  }
  const whole = { ...text, message: { ...text.message, text: 'hello' } }
  const current = {
    ...snapshot,
    turns: [{ ...turn, items: [accepted, done, whole] }],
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

test('a thought cut off without its daemon stops running when its turn ends', async () => {
  const turn = { id: 'turn', index: 1, position: 'a', threadId: 'main', startedAt: at }
  const thought = {
    id: 'thought',
    threadId: 'main',
    turnId: turn.id,
    position: 'b',
    at,
    message: { id: 'thought', kind: 'assistant.reason', text: 'half a thought' },
    state: 'streaming'
  }
  const ctx = context(async (url) =>
    new URL(String(url)).pathname.endsWith('/watch')
      ? events([
          ['snapshot', { session: snapshot }],
          ['turn', { turn: { ...turn, state: 'running' } }],
          ['item', { item: thought }],
          ['turn', { turn: { ...turn, state: 'killed', endedAt: at } }]
        ])
      : Response.json(session)
  )
  const states: unknown[] = []
  let state = EMPTY_STRUCTURED_AGENT_SESSION
  await subscribe(ctx, session.id, (event) => {
    if (event.type !== 'end') {
      state = reduceStructuredAgentSession(state, { type: 'event', event })
      const body = state.items.find(({ itemId }) => itemId === thought.id)?.body
      states.push(body?.kind === 'message' ? (body.state ?? 'over') : null)
    }
  })
  expect(states).toEqual([null, null, 'running', 'over'])
})

test('a session list begins with one whole read of the watch, then follows its changes', async () => {
  const row = (id: string, running = false) => ({
    session: { ...session, id, summary: { ...session.summary, running } }
  })
  const answers = [
    new Response(`event: session\ndata: ${JSON.stringify(row('ses_deleted_meanwhile'))}\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' }
    }),
    events([
      ['session', row('ses_new')],
      ['session', row('ses_old')],
      ['synced', { hasMore: false }],
      ['session', row('ses_old', true)],
      ['sessionDeleted', { sessionId: 'ses_new', agentId: session.agentId }]
    ])
  ]
  const ctx = context(async () => answers.shift() ?? Response.error())
  const seen: unknown[] = []
  await watchSessionTabs(ctx, (event) => {
    seen.push(
      event.type === 'snapshot'
        ? event.sessions.map(({ sessionId }) => sessionId)
        : event.type === 'status'
          ? [event.session.sessionId, event.session.status]
          : event
    )
  })
  expect(seen).toEqual([
    ['ses_new', 'ses_old'],
    ['ses_old', 'working'],
    { type: 'removed', sessionIds: ['ses_new'] },
    { type: 'end' }
  ])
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
