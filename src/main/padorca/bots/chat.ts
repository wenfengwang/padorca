import {
  chatPaneKey,
  structuredAgentSessionTabId
} from '../../../shared/agent-session/view/chat-pane-address'
import type { Bot } from '../../../shared/bot-types'
import {
  buildBotChatTree,
  HOME_CHAT_TITLE,
  type BotChatHostFacts
} from '../../../shared/bots/bot-chat-tree-model'
import { BOT_HOME_NAME } from '../../../shared/bots/bot-home-of'
import { botFirstKickoff } from '../../../shared/bots/bot-import'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { botChatTreeForViewer } from '../../bots/bot-chat-tree-viewer'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import type { RuntimeContext } from '../context'
import {
  conflict,
  onAgent,
  openChat,
  reserveChat,
  sessionTabs,
  setChatHidden,
  unavailable
} from '../sessions/access'
import { sessionConfig } from '../sessions/catalog'
import { recordedInput } from '../sessions/history'
import { startSession } from '../sessions/mutations'
import { resolveWorkspace } from '../workspace'
import { scope } from '../workspace/sandbox'
import { verifyHome } from './home'
import { bindHome, readBot } from './store'

const queues = new Map<string, Promise<void>>()

export function openHome(ctx: RuntimeContext, id: string): Promise<Bot> {
  return runKeyedSerializedOperation(queues, JSON.stringify([scope(ctx), id]), async () => {
    const { bot, nativeId, kickoffId } = readBot(ctx, id)
    if (bot.chatSessionId) {
      const { session } = await openChat(ctx, bot.chatSessionId)
      if (sessionTabs(ctx).get(session.id)?.hidden) {
        setChatHidden(ctx, session, false)
        publishTabsChanged(ctx)
      }
      return bot
    }
    await ctx.authorize(ctx.signal)
    const key = folderWorkspaceKey(bot.folderWorkspaceId)
    const { cwd, worktreeId } = await resolveWorkspace(ctx, `id:${key}`)
    if (worktreeId !== key || cwd !== `.orca/bots/${bot.folder}`) {
      unavailable()
    }
    await verifyHome(ctx, bot)
    const reservation = reserveChat(
      ctx,
      nativeId,
      structuredAgentSessionTabId(nativeId),
      `bot:${id}`
    )
    const text = botFirstKickoff(bot)
    const { chat } = await startSession(ctx, reservation, {
      nativeId,
      agent: bot.agent,
      cwd,
      title: BOT_HOME_NAME,
      config: sessionConfig(bot.launch?.model ? { model: bot.launch.model } : {}),
      opening: { messageId: kickoffId, text, metadata: { padorcaOrigin: 'bot-created' } }
    })
    const view = await chat.handle.view({ turns: 20 }, { signal: ctx.signal })
    if (
      !onAgent(ctx, view) ||
      view.id !== chat.session.id ||
      view.externalId !== reservation.externalId ||
      view.cwd !== cwd ||
      view.harness !== chat.session.harness
    ) {
      unavailable()
    }
    const input = await recordedInput(ctx, chat, view, kickoffId)
    if (
      !input ||
      input.actor?.kind !== 'user' ||
      input.actor.id !== ctx.userId ||
      input.threadId !== 'main' ||
      input.message?.kind !== 'user.text' ||
      input.message.text !== text
    ) {
      conflict()
    }
    const saved = bindHome(ctx, bot, nativeId, chat.session, reservation.bind)
    publishTabsChanged(ctx)
    publishClientEvent(ctx, { type: 'botsChanged', botIds: [id], kinds: ['bot', 'chats'] })
    return saved
  })
}

export async function readChatTree(ctx: RuntimeContext, id: string) {
  const { bot } = readBot(ctx, id)
  const chats: BotChatHostFacts[] = []
  if (bot.chatSessionId) {
    const { session, nativeId } = await openChat(ctx, bot.chatSessionId)
    const { summary } = session
    const ended = summary.lastTurn?.endedAt
    const finished = ended?.recordedAt ?? ended?.occurredAt
    chats.push({
      chatId: nativeId,
      title: HOME_CHAT_TITLE,
      origin: 'home',
      whoseHome: 'owner',
      live: summary.pendingQuestions.length
        ? 'needs-you'
        : summary.running || summary.queued
          ? 'replying'
          : 'idle',
      lastActiveAt: Date.parse(summary.lastActivityAt),
      tab: !sessionTabs(ctx).get(session.id)?.hidden,
      ...(finished
        ? { turnDone: { paneKey: chatPaneKey(nativeId), at: Date.parse(finished) } }
        : {}),
      closed: false,
      unread: false
    })
  }
  return botChatTreeForViewer(
    buildBotChatTree({ chats, placed: [], workers: new Map() }),
    { bot, person: 'owner' },
    { page: false }
  )
}
