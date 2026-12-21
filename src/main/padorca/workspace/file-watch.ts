import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { createFileWatchEventBatcher } from '../../runtime/rpc/methods/files/file-watch-event-batcher'
import type { RuntimeStream } from '../context'
import { resolveCheckout } from './catalog'
import { childPath, inside, params, parse, selector } from './sandbox'

export const watchFiles: RuntimeStream = async (ctx, value, emit) => {
  const id = parse(selector, params(ctx, value).worktree)
  const { root, worktree } = await resolveCheckout(ctx, id)
  const subscriptionId = randomUUID()
  const batch = createFileWatchEventBatcher(id, emit, 'interval')
  const watcher = ctx.agent.files.watch(worktree.cwd === '.' ? {} : { path: worktree.cwd }, {
    signal: ctx.signal
  })
  let ready = false
  const ownPath = (value: string) => {
    try {
      const path = posix.isAbsolute(value) ? inside(root, value) : value
      if (path === worktree.cwd) {
        return worktree.path
      }
      const child = childPath(worktree.cwd, path)
      return child ? posix.join(worktree.path, child) : null
    } catch {
      return null
    }
  }
  try {
    emit({ type: 'starting', subscriptionId })
    for await (const event of watcher) {
      if (ctx.signal.aborted) {
        break
      }
      if (event.kind === 'resync') {
        if (!ready) {
          emit({ type: 'ready', subscriptionId })
        }
        ready = true
        batch.push([{ kind: 'overflow', absolutePath: worktree.path }])
        batch.flush()
        continue
      }
      const path = ownPath(event.path)
      if (event.change === 'moved') {
        const dest = event.to && ownPath(event.to)
        if (dest && path) {
          batch.push([{ kind: 'rename', absolutePath: dest, oldAbsolutePath: path }])
        } else if (path) {
          batch.push([{ kind: 'delete', absolutePath: path }])
        } else if (dest) {
          batch.push([{ kind: 'create', absolutePath: dest }])
        }
      } else if (path) {
        const kind =
          event.change === 'modified' ? 'update' : event.change === 'created' ? 'create' : 'delete'
        batch.push([{ kind, absolutePath: path }])
      }
    }
    batch.flush()
    emit({ type: 'end' })
  } finally {
    batch.dispose()
    watcher.close()
  }
}
