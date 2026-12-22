import { EventEmitter } from 'node:events'
import { posix } from 'node:path'
import type {
  CloneTargetArgs,
  CloneTargetCheck
} from '../../../shared/git/clone/clone-target-check'
import {
  RepoClone,
  RepoCloneCancel,
  RepoCloneCancellable
} from '../../../shared/rpc-contract/projects/repo-params'
import { publishClientEvent, publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext, type RuntimeStream } from '../context'
import { publicRepo, register } from './catalog'
import { assertOrdinaryWorkspace } from './folder-workspaces'
import { githubRemote, gitRequest } from './git-command'
import {
  directoryInput,
  invalid,
  params,
  parse,
  relativePath,
  sandboxRoot,
  scope,
  selector,
  statPath,
  verifyPaths
} from './sandbox'

const progress = new EventEmitter()
const cloning = new Set<string>()
const operations = new Map<string, AbortController>()
const cancelled = new Set<string>()

function operationKey(ctx: RuntimeContext, id: string) {
  return JSON.stringify([scope(ctx), id])
}

export const gitStreams: Record<string, RuntimeStream> = {
  'repo.cloneProgress': async (ctx, value, emit) => {
    const { operationId } = parse(RepoCloneCancel, params(ctx, value))
    const key = operationKey(ctx, operationId)
    progress.on(key, emit)
    try {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true })
        emit({ type: 'ready' })
      })
    } finally {
      progress.off(key, emit)
    }
  }
}

async function targetPath(ctx: RuntimeContext, args: CloneTargetArgs) {
  const { name, owner, url } = githubRemote(args.url)
  const folderName = relativePath(args.folderName ?? name)
  if (folderName.includes('/') || Buffer.byteLength(folderName) > 255 || !folderName.trim()) {
    invalid('Enter a single folder name.')
  }
  const root = await sandboxRoot(ctx)
  const parent = directoryInput(root, parse(selector, args.destination))
  const cwd = relativePath(posix.join(parent, folderName))
  assertOrdinaryWorkspace(ctx, parent)
  assertOrdinaryWorkspace(ctx, cwd)
  await verifyPaths(ctx, root, [parent])
  if (!(await statPath(ctx, parent))?.isDirectory) {
    invalid('The parent folder does not exist.')
  }
  return {
    root,
    parent,
    cwd,
    folderName,
    owner,
    url,
    lock: JSON.stringify([ctx.projectId, ctx.agentId, cwd])
  }
}

type TargetPath = Awaited<ReturnType<typeof targetPath>>

async function targetStatus(ctx: RuntimeContext, target: TargetPath): Promise<CloneTargetCheck> {
  const { root, parent, cwd, folderName, owner, lock } = target
  const stat = await statPath(ctx, cwd)
  if (!cloning.has(lock)) {
    if (!stat) {
      return { status: 'free', folderName }
    }
    if (stat.isDirectory) {
      await verifyPaths(ctx, root, [cwd])
      const entries = ctx.agent.files.list({ path: cwd, limit: 1 }, { signal: ctx.signal })
      if ((await entries[Symbol.asyncIterator]().next()).done) {
        return { status: 'free', folderName, existingDirectory: true }
      }
    }
  }
  let suggestedFolderName: string | null = null
  for (const suffix of [owner, '2', '3', '4', '5']) {
    const candidate = `${folderName}-${suffix}`
    if (
      Buffer.byteLength(candidate) <= 255 &&
      !(await statPath(ctx, posix.join(parent, candidate)))
    ) {
      suggestedFolderName = candidate
      break
    }
  }
  const reason =
    stat?.isDirectory && (await statPath(ctx, posix.join(cwd, '.git')))
      ? 'other-repository'
      : 'not-empty'
  return { status: 'taken', folderName, reason, suggestedFolderName }
}

async function clone(ctx: RuntimeContext, args: CloneTargetArgs, key?: string) {
  const target = await targetPath(ctx, args)
  const { lock, parent, folderName, url, root, cwd } = target
  if ((await targetStatus(ctx, target)).status !== 'free' || cloning.has(lock)) {
    invalid('This clone destination is already in use. Choose another folder.')
  }
  cloning.add(lock)
  try {
    scope(ctx)
    const stream = ctx.agent.exec.stream(
      gitRequest(parent, [
        'clone',
        '--progress',
        '--no-recurse-submodules',
        '--template=',
        '--',
        url,
        folderName
      ]),
      { signal: ctx.signal }
    )
    let complete = false
    let carry = ''
    const close = () => stream.close()
    ctx.signal.addEventListener('abort', close, { once: true })
    try {
      for await (const event of stream) {
        if (event.kind === 'exit') {
          complete = event.exitCode === 0 && !event.signal
          break
        }
        if (key && event.kind === 'stderr') {
          const lines = (carry + event.data).split(/[\r\n]/)
          carry = lines.pop()?.slice(-256) ?? ''
          for (const line of lines) {
            const match =
              /^(Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content):\s+(\d{1,3})%/.exec(
                line
              )
            if (match && Number(match[2]) <= 100) {
              progress.emit(key, { phase: match[1], percent: Number(match[2]) })
            }
          }
        }
      }
    } finally {
      ctx.signal.removeEventListener('abort', close)
      stream.close()
    }
    ctx.signal.throwIfAborted()
    if (!complete) {
      throw new RuntimeError(
        'command_failed',
        'Clone failed. Check the repository URL, GitHub access and destination folder.'
      )
    }
    const repo = await register(ctx, root, cwd, 'git')
    publishClientEvent(ctx, { type: 'reposChanged' })
    publishTabsChanged(ctx)
    return { repo: publicRepo(repo) }
  } finally {
    cloning.delete(lock)
  }
}

export const cloneCalls: Record<string, RuntimeCall> = {
  'repo.checkCloneTarget': async (ctx, value) => {
    const target = await targetPath(ctx, parse(RepoClone, params(ctx, value)))
    return { target: await targetStatus(ctx, target) }
  },
  'repo.clone': async (ctx, value) => clone(ctx, parse(RepoClone, params(ctx, value))),
  'repo.cloneCancellable': async (ctx, value) => {
    const args = parse(RepoCloneCancellable, params(ctx, value))
    const key = operationKey(ctx, args.operationId)
    if (cancelled.has(key)) {
      return { cancelled: true }
    }
    if (operations.has(key)) {
      invalid('This clone is already running.')
    }
    const controller = new AbortController()
    operations.set(key, controller)
    try {
      return await clone(
        { ...ctx, signal: AbortSignal.any([controller.signal, ctx.signal]) },
        args,
        key
      )
    } catch (error) {
      if (controller.signal.aborted) {
        return { cancelled: true }
      }
      throw error
    } finally {
      operations.delete(key)
    }
  },
  'repo.cloneCancel': async (ctx, value) => {
    const { operationId } = parse(RepoCloneCancel, params(ctx, value))
    const key = operationKey(ctx, operationId)
    const controller = operations.get(key)
    // Cancellation can win the authorization race with the opening RPC.
    if (!cancelled.has(key)) {
      if (cancelled.size >= 1024) {
        cancelled.delete(cancelled.values().next().value ?? '')
      }
      cancelled.add(key)
    }
    controller?.abort()
    return { cancelled: !!controller, outcome: controller ? 'cancelled' : 'unconfirmed' }
  }
}
