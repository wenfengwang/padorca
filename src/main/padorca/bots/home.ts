import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { botFolderName, type Bot } from '../../../shared/bot-types'
import { proposalSoul } from '../../../shared/bots/bot-proposal'
import type { BotCreateParams } from '../../../shared/rpc-contract/bots-params'
import { generatedBotHomeFiles, seededBotHomeFiles } from '../../bots/bot-home'
import { RuntimeError, type RuntimeContext } from '../context'
import { botHomeAccess, registerBotHome } from '../workspace'
import { fileTarget, run, sandboxRoot, statPath, stdout, verifyPaths } from '../workspace/sandbox'

const parent = '.orca/bots'

function notOwned(): never {
  throw new RuntimeError('bot_folder_not_owned', 'bot_folder_not_owned')
}

async function reserveFolder(ctx: RuntimeContext, root: string, slug: string): Promise<string> {
  for (const path of ['.orca', parent]) {
    if (!(await statPath(ctx, path))) {
      const result = await run(ctx, '.', ['mkdir', '--', path])
      if (result.exitCode !== 0 && !(await statPath(ctx, path))?.isDirectory) {
        notOwned()
      }
    }
    await verifyPaths(ctx, root, [path])
  }
  for (let i = 1; ; i++) {
    const folder = i === 1 ? slug : `${slug}-${i}`
    const cwd = posix.join(parent, folder)
    if (botHomeAccess(ctx, cwd)) {
      continue
    }
    const result = await run(ctx, '.', ['mkdir', '--', cwd])
    if (result.exitCode === 0) {
      await verifyPaths(ctx, root, [cwd])
      return folder
    }
    if (!result.stderr.endsWith('File exists\n')) {
      notOwned()
    }
  }
}

// Orca's full instructions require its authenticated CLI and memory repair service.
function homeInstructions(bot: Bot): string {
  return [
    `# ${bot.name}`,
    '',
    `You are ${bot.name}, a bot that runs in Orca. This folder is your home.`,
    '',
    '- SOUL.md says who you are and how you work. When your owner changes how you work, update it to match.',
    '- MEMORY.md is your memory: one line per fact, details in memory/<topic>.md.',
    '- Keep it current: date new lines, never store secrets.',
    '',
    '## First run',
    '',
    "Only on the original creation notice that opens this chat, run no commands and read nothing. Reply with one short sentence: a greeting that ends with the first question, e.g. 'Hi! What should I start on?' (use your own words for your job). Don't restate your name, your purpose, or who set you up; the chat already shows them. Nothing else: no list of what you can do, no ideas, no choices.",
    ''
  ].join('\n')
}

export async function createHome(
  ctx: RuntimeContext,
  draft: Omit<Bot, 'folder' | 'folderWorkspaceId'>,
  seed: BotCreateParams['seed']
): Promise<Bot> {
  const root = await sandboxRoot(ctx)
  const folder = await reserveFolder(ctx, root, botFolderName(draft.name))
  const cwd = posix.join(parent, folder)
  const bot = { ...draft, folder, folderWorkspaceId: randomUUID() }
  stdout(await run(ctx, cwd, ['mkdir', '--', 'memory']), 'Cannot create the bot memory directory.')
  const files = [
    ...seededBotHomeFiles(bot, seed ? proposalSoul(bot.name, seed) : undefined),
    ...generatedBotHomeFiles(bot).filter(({ path }) => path === 'bot.json' || path === 'CLAUDE.md'),
    { path: 'AGENTS.md', text: homeInstructions(bot) }
  ]
  for (const file of files) {
    const target = await fileTarget(ctx, root, cwd, file.path)
    if (target.stat) {
      notOwned()
    }
    await ctx.agent.files.write(target.location, file.text, {
      signal: ctx.signal,
      author: { id: ctx.userId }
    })
  }
  await registerBotHome(ctx, { id: bot.folderWorkspaceId, name: bot.name, cwd, agent: bot.agent })
  return bot
}

export async function verifyHome(ctx: RuntimeContext, bot: Bot): Promise<void> {
  const cwd = posix.join(parent, bot.folder)
  if (botHomeAccess(ctx, cwd) !== 'owned') {
    notOwned()
  }
  const root = await sandboxRoot(ctx)
  const { stat, location } = await fileTarget(ctx, root, cwd, 'bot.json')
  if (!stat || stat.isDirectory || stat.size > 16 * 1024) {
    notOwned()
  }
  const { data } = await ctx.agent.files.read(location, {}, { signal: ctx.signal })
  try {
    const record: unknown = JSON.parse(Buffer.from(data).toString('utf8'))
    if (record && typeof record === 'object' && 'id' in record && record.id === bot.id) {
      return
    }
  } catch {
    notOwned()
  }
  notOwned()
}
