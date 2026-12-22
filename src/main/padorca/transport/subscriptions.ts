import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { AgentSessionSubscribeEvent } from '../../../shared/agent-session/agent-session-wire'
import { sendingTextAppends } from '../../../shared/agent-session/view/live-read/agent-session-text-append'
import { getSubscriptionId } from '../../../shared/remote-runtime/control/remote-runtime-shared-control-protocol'
import {
  clientAcceptsSessionTabsTabDelta,
  createSessionTabsTabDeltaEncoder
} from '../../../shared/remote-runtime/session-graph/session-tabs-tab-delta'
import { AccountsUnsubscribeParams } from '../../../shared/rpc-contract/accounts/accounts-params'
import { ClientEventsUnsubscribeParams } from '../../../shared/rpc-contract/client-ui/client-events-params'
import { FileUnwatch } from '../../../shared/rpc-contract/filesystem/files-params'
import { SessionTabsUnsubscribeAllParams } from '../../../shared/rpc-contract/session-tabs/session-tabs-params'
import { SessionTabsUnsubscribe } from '../../../shared/rpc-contract/session-tabs/session-tabs-schemas-params'
import { UnsubscribeParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-params'
import { SubscribeParams } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-subscribe-params'
import { formatZodError } from '../../runtime/rpc/rpc-argument-errors'
import { RuntimeError } from '../context'

export type ActiveRequest = {
  id: string
  method: string
  params?: unknown
  controller: AbortController
  subscriptionId?: string
  done: PromiseWithResolvers<void>
}

export const unsubscribed = Symbol('unsubscribed')

function parse<T>(schema: z.ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params)
  if (!result.success) {
    throw new RuntimeError('invalid_argument', formatZodError(result.error))
  }
  return result.data
}

export function unsubscribe(
  request: ActiveRequest,
  pending: Iterable<ActiveRequest>
): Promise<{ unsubscribed: boolean }> | undefined {
  async function stop(method: string, matches: (entry: ActiveRequest) => boolean) {
    const closing: Promise<void>[] = []
    for (const entry of pending) {
      // Authorization may have yielded to a new subscribe. Never cancel a later registration.
      if (entry === request) {
        break
      }
      if (entry.method === method && matches(entry)) {
        entry.controller.abort(unsubscribed)
        closing.push(entry.done.promise)
      }
    }
    await Promise.all(closing)
    return { unsubscribed: method !== 'runtime.clientEvents.subscribe' || closing.length > 0 }
  }

  const { params } = request
  switch (request.method) {
    case 'files.unwatch': {
      const { subscriptionId } = parse(FileUnwatch, params)
      return stop('files.watch', (entry) => entry.subscriptionId === subscriptionId)
    }
    case 'accounts.unsubscribe': {
      const { subscriptionId } = parse(AccountsUnsubscribeParams, params)
      return stop('accounts.subscribe', (entry) => entry.subscriptionId === subscriptionId)
    }
    case 'runtime.clientEvents.unsubscribe': {
      const { subscriptionId } = parse(ClientEventsUnsubscribeParams, params)
      return stop(
        'runtime.clientEvents.subscribe',
        (entry) => entry.subscriptionId === subscriptionId
      )
    }
    case 'session.tabs.unsubscribeAll': {
      const id = parse(SessionTabsUnsubscribeAllParams, params)?.subscriptionId
      return stop('session.tabs.subscribeAll', (entry) => !id || entry.id === id)
    }
    case 'session.tabs.unsubscribe': {
      const { worktree, subscriptionId } = parse(SessionTabsUnsubscribe, params)
      return stop('session.tabs.subscribe', (entry) => {
        const target = SessionTabsUnsubscribe.safeParse(entry.params)
        return (
          target.success &&
          (!subscriptionId || entry.id === subscriptionId) &&
          target.data.worktree.replace(/^id:/, '') === worktree.replace(/^id:/, '')
        )
      })
    }
    case 'agentSession.unsubscribe': {
      const { sessionId, subscriptionId } = parse(UnsubscribeParams, params)
      return stop('agentSession.subscribe', (entry) => {
        const target = SubscribeParams.safeParse(entry.params)
        return (
          target.success &&
          (!subscriptionId || entry.id === subscriptionId) &&
          target.data.sessionId === sessionId
        )
      })
    }
    default:
      return undefined
  }
}

export function sessionSubscription(
  params: unknown,
  emit: (event: AgentSessionSubscribeEvent) => void
) {
  const { sessionId, capabilities } = parse(SubscribeParams, params)
  return {
    sessionId,
    emit: capabilities?.textAppend === 1 ? sendingTextAppends(emit, capabilities) : emit
  }
}

export function streamEmitter(
  request: ActiveRequest,
  capabilities: readonly string[],
  emit: (value: unknown) => void
): (value: unknown) => void {
  switch (request.method) {
    case 'session.tabs.subscribe':
    case 'session.tabs.subscribeAll': {
      if (!clientAcceptsSessionTabsTabDelta(capabilities)) {
        break
      }
      const delta = createSessionTabsTabDeltaEncoder(capabilities)
      return (event) => {
        if (event && typeof event === 'object' && 'type' in event) {
          if (
            event.type === 'snapshots' &&
            'snapshots' in event &&
            Array.isArray(event.snapshots)
          ) {
            return emit({ ...event, snapshots: event.snapshots.map(delta.full) })
          }
          if (
            'worktree' in event &&
            typeof event.worktree === 'string' &&
            'tabs' in event &&
            Array.isArray(event.tabs)
          ) {
            const frame = { ...event, worktree: event.worktree, tabs: event.tabs }
            return emit(event.type === 'snapshot' ? delta.full(frame) : delta.update(frame))
          }
        }
        emit(event)
      }
    }
    case 'accounts.subscribe':
    case 'files.watch':
    case 'runtime.clientEvents.subscribe':
      return (event) => {
        request.subscriptionId ??= getSubscriptionId(event) ?? undefined
        if (
          !request.subscriptionId &&
          request.method === 'accounts.subscribe' &&
          event &&
          typeof event === 'object' &&
          'snapshot' in event
        ) {
          request.subscriptionId = randomUUID()
          emit({ ...event, type: 'ready', subscriptionId: request.subscriptionId })
        } else {
          emit(event)
        }
      }
  }
  return emit
}
