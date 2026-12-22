import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { BotProposalSeedSchema } from '../../../shared/bots/bot-proposal'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import { BotChat, BotChatTreeRead, BotCreate } from '../../../shared/rpc-contract/bots-params'
import { freeBotName } from '../../bots/bot-free-name'
import { newBotRecord } from '../../bots/bot-new-record'
import { formatZodError } from '../../runtime/rpc/rpc-argument-errors'
import { publishClientEvent } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { unsupported } from '../sessions/access'
import { sessionConfig, supports } from '../sessions/catalog'
import { scope } from '../workspace/sandbox'
import { openHome, readChatTree } from './chat'
import { createHome } from './home'
import { insertBot, listBots } from './store'

const standalone = lazyZodSchema(() =>
  BotCreate.pick({
    name: true,
    agent: true,
    launch: true,
    avatar: true,
    avatarColor: true,
    avatarOutfit: true
  })
    .extend({ seed: BotProposalSeedSchema.pick({ purpose: true }).strict().optional() })
    .strict()
)
const queues = new Map<string, Promise<void>>()

async function create(
  ctx: RuntimeContext,
  input: z.infer<typeof standalone>,
  connection: AbortSignal
) {
  const owner = scope(ctx)
  const { launch } = input
  if (launch) {
    if (
      !launch.model ||
      launch.options ||
      sessionConfig({ model: launch.model }).model !== launch.model
    ) {
      unsupported()
    }
    const models = await ctx.agent.models({ limit: 200 }, { signal: ctx.signal }).all()
    if (!models.some(({ name }) => name === launch.model)) {
      unsupported()
    }
  }
  const bot = await runKeyedSerializedOperation(queues, owner, async () => {
    let name: string
    try {
      name = freeBotName(listBots(ctx), input.name)
    } catch (error) {
      if (error instanceof Error && error.message === 'bot_name_taken') {
        throw new RuntimeError('bot_name_taken', 'bot_name_taken')
      }
      throw error
    }
    const draft = newBotRecord({ ...input, name }, Date.now())
    if (!(await supports(ctx, draft.agent))) {
      unsupported()
    }
    return insertBot(ctx, draft, () => createHome(ctx, draft, input.seed))
  })
  publishClientEvent(ctx, { type: 'botsChanged', botIds: [bot.id], kinds: ['bot'] })
  // The bot is durable. chat.open resumes the same reservation if the kickoff loses its receipt.
  const signal = AbortSignal.any([connection, AbortSignal.timeout(30_000)])
  if (!signal.aborted) {
    void openHome({ ...ctx, signal }, bot.id).catch(() => {
      if (!signal.aborted) {
        console.warn('[bots] first-run kickoff not confirmed')
      }
    })
  }
  return { bot }
}

function call<T>(
  schema: z.ZodType<T>,
  handle: (ctx: RuntimeContext, params: T) => Promise<unknown>
): RuntimeCall {
  return async (ctx, params) => {
    const result = schema.safeParse(params ?? {})
    if (!result.success) {
      throw new RuntimeError('invalid_argument', formatZodError(result.error))
    }
    return handle(ctx, result.data)
  }
}

export function createBotCalls(connection: AbortSignal): Record<string, RuntimeCall> {
  return {
    'bots.list': call(z.strictObject({}), async (ctx) => ({
      bots: listBots(ctx),
      botsEnabled: true
    })),
    'bots.create': call(standalone, (ctx, input) => create(ctx, input, connection)),
    'bots.chat.open': call(BotChat.strict(), async (ctx, { botId }) => ({
      sessionId: (await openHome(ctx, botId)).chatSessionId
    })),
    'bots.chatTree': call(BotChatTreeRead.pick({ botId: true }).strict(), (ctx, { botId }) =>
      readChatTree(ctx, botId)
    )
  }
}
