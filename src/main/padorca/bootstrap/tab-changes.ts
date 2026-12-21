import { randomUUID } from 'node:crypto'
import type { RuntimeClientEvent } from '../../../shared/remote-runtime/session-graph/runtime-client-events'
import type { RuntimeContext } from '../context'

const publicationEpoch = randomUUID()
let snapshotVersion = 0

export function nextTabRevision(): { publicationEpoch: string; snapshotVersion: number } {
  return { publicationEpoch, snapshotVersion: ++snapshotVersion }
}

type Listener = (event: RuntimeClientEvent | 'tabs') => void
const observers = new Map<string, Set<Listener>>()

function owner(ctx: RuntimeContext): string {
  return JSON.stringify([ctx.userId, ctx.projectId, ctx.agentId])
}

export function publishTabsChanged(ctx: RuntimeContext): void {
  for (const listener of observers.get(owner(ctx)) ?? []) {
    listener('tabs')
  }
}

export function publishClientEvent(ctx: RuntimeContext, event: RuntimeClientEvent): void {
  for (const listener of observers.get(owner(ctx)) ?? []) {
    listener(event)
  }
}

export function observeChanges(ctx: RuntimeContext, listener: Listener): () => void {
  const key = owner(ctx)
  const listeners = observers.get(key) ?? new Set<Listener>()
  listeners.add(listener)
  observers.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      observers.delete(key)
    }
  }
}
