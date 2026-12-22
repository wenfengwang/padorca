import type { SessionSnapshot, TurnPage } from '@paddockai/server'
import {
  AGENT_SESSION_HISTORY_DEFAULT_LIMIT,
  AGENT_SESSION_INITIAL_HISTORY_LIMIT,
  type AgentSessionHistoryPage,
  type AgentSessionHistoryRequest,
  type AgentSessionHistoryResult,
  type AgentSessionSubscribeEvent
} from '../../../shared/agent-session/agent-session-wire'
import type { RuntimeContext } from '../context'
import { checked, openChat, snapshot, type OpenChat } from './access'
import { FENCE, currentWork, lifecycle, messageId, type Projected } from './projection'
import { requestsMarker } from './questions'
import { Timeline } from './timeline'

function windowPage(
  nativeId: string,
  view: SessionSnapshot,
  rows: Projected[],
  hasOlder: boolean,
  direction: 'before' | 'tail',
  liveSequence: number
): AgentSessionHistoryPage {
  const epoch = view.id
  const cursor = (row?: Projected) => (row ? { epoch, sequence: row.row.sequence } : null)
  const oldest = cursor(rows[0])
  const newest = cursor(rows.at(-1))
  const liveCursor = { epoch, sequence: liveSequence }
  return {
    sessionId: nativeId,
    epoch,
    fence: FENCE,
    direction,
    items: rows.map(({ row }) => row),
    removedItemIds: [],
    submissions: rows.flatMap(({ submission }) => (submission ? [submission] : [])),
    window: {
      oldest,
      newest,
      nextCursor: direction === 'tail' ? liveCursor : (oldest ?? { epoch, sequence: 0 })
    },
    liveCursor,
    hasOlder,
    hasNewer: direction === 'before',
    hostNow: Date.now(),
    ...currentWork(view)
  }
}

export function tailPage(
  ctx: RuntimeContext,
  nativeId: string,
  view: SessionSnapshot,
  limit = AGENT_SESSION_INITIAL_HISTORY_LIMIT,
  timeline = new Timeline(ctx, nativeId, view)
) {
  const rows = timeline.load(view, view.queue)
  return windowPage(
    nativeId,
    view,
    rows.slice(-limit),
    !!view.nextCursor || rows.length > limit,
    'tail',
    timeline.sequence
  )
}

export async function history(
  ctx: RuntimeContext,
  params: AgentSessionHistoryRequest
): Promise<AgentSessionHistoryResult> {
  const chat = await openChat(ctx, params.sessionId)
  const view = await snapshot(ctx, chat)
  const limit = params.limit ?? AGENT_SESSION_HISTORY_DEFAULT_LIMIT
  if (params.direction === 'tail') {
    return { ok: true, page: tailPage(ctx, chat.nativeId, view, limit) }
  }
  if (!params.cursor || params.cursor.epoch !== view.id || params.direction === 'after') {
    return {
      ok: false,
      reset: params.cursor?.epoch !== view.id ? 'epoch_changed' : 'cursor_compacted',
      page: tailPage(ctx, chat.nativeId, view, limit)
    }
  }
  const before = params.cursor.sequence
  const timeline = new Timeline(ctx, chat.nativeId, view)
  let rows = timeline.load(view, view.queue).filter(({ row }) => row.sequence < before)
  const liveSequence = timeline.sequence
  let cursor = view.nextCursor
  while (
    cursor &&
    rows.length < limit &&
    (!rows.length || rows[0]!.row.sequence > (params.fromSequence ?? 0))
  ) {
    const older = await chat.handle.history({ cursor, limit: 50 }, { signal: ctx.signal })
    const previous = timeline.load(older).filter(({ row }) => row.sequence < before)
    rows = [...previous, ...rows]
    cursor = older.nextCursor
  }
  const selected = rows
    .filter(({ row }) => row.sequence >= (params.fromSequence ?? 0))
    .slice(-limit)
  return {
    ok: true,
    page: windowPage(
      chat.nativeId,
      view,
      selected,
      !!cursor || rows.length > selected.length,
      'before',
      liveSequence
    )
  }
}

export async function recordedInput(
  ctx: RuntimeContext,
  chat: OpenChat,
  view: SessionSnapshot,
  id: string
) {
  let page: TurnPage = view
  const queued = view.queue.find((item) => item.id === id)
  if (queued) {
    return queued
  }
  for (;;) {
    const found =
      page.items.find((item) => item.id === id) ??
      page.turns.flatMap((turn) => turn.items).find((item) => item.id === id)
    if (found?.kind === 'input') {
      return found
    }
    if (!page.nextCursor) {
      return null
    }
    page = await chat.handle.history({ cursor: page.nextCursor, limit: 50 }, { signal: ctx.signal })
  }
}

export async function subscribe(
  ctx: RuntimeContext,
  nativeId: string,
  emit: (value: AgentSessionSubscribeEvent) => void
): Promise<void> {
  const chat = await openChat(ctx, nativeId)
  // On every client reconnect take a fresh SDK snapshot. The SDK resumes its own watch cursor.
  const stream = chat.handle.watch({ turns: 20, signal: ctx.signal })
  const timeline = new Timeline(ctx, nativeId, chat.session)
  let work = currentWork(chat.session)
  let initialized = false
  try {
    for await (const update of stream) {
      if (ctx.signal.aborted || update.kind === 'end') {
        break
      }
      if (update.kind === 'snapshot') {
        const view = checked(ctx, update.session, chat.session)
        const page = tailPage(ctx, nativeId, view, AGENT_SESSION_INITIAL_HISTORY_LIMIT, timeline)
        work = currentWork(view)
        emit({
          type: 'snapshot',
          sessionId: nativeId,
          page,
          fence: FENCE,
          currentRequests: requestsMarker(nativeId, view)
        })
        initialized = true
        continue
      }
      if (!initialized) {
        continue
      }
      let rows: Projected[] = []
      let removedItemIds: string[] = []
      if (update.kind === 'session') {
        const session = checked(ctx, update.session, chat.session)
        work = currentWork(session)
      } else if (update.kind === 'turn' || update.kind === 'item') {
        const source = update.kind === 'turn' ? update.turn : update.item
        if (source.threadId !== 'main') {
          continue
        }
        const changes = timeline.update(source)
        rows = changes.rows
        removedItemIds = changes.removedItemIds
        if (update.kind === 'turn') {
          const turn = lifecycle(update.turn, Date.now())
          work = {
            ...work,
            latestTurn: { itemId: source.id, observedAt: turn.startedAt!, turn },
            working: update.turn.state === 'running' || update.turn.state === 'unknown'
          }
        }
      } else {
        continue
      }
      emit({
        type: 'batch',
        sessionId: nativeId,
        fence: FENCE,
        ...work,
        ...(update.kind === 'session'
          ? { currentRequests: requestsMarker(nativeId, update.session) }
          : {}),
        batch: {
          items: rows.map(({ row }) => row),
          submissions: rows.flatMap(({ submission }) => (submission ? [submission] : [])),
          removedItemIds,
          cursor: { epoch: chat.session.id, sequence: timeline.sequence }
        }
      })
    }
  } finally {
    stream.close()
  }
  if (!ctx.signal.aborted) {
    emit({ type: 'end' })
  }
}

export async function sendRecorded(
  ctx: RuntimeContext,
  sessionId: string,
  clientMessageId: string
) {
  const chat = await openChat(ctx, sessionId)
  const input = await recordedInput(
    ctx,
    chat,
    await snapshot(ctx, chat),
    messageId(ctx, sessionId, clientMessageId)
  )
  return {
    recorded:
      input?.actor.kind === 'user' &&
      input.actor.id === ctx.userId &&
      input.message.metadata.padorcaClientMessageId === clientMessageId
  }
}
