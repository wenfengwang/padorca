import type { PreloadApi } from '../../../../../preload/api-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { toRuntimeExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { unwrapRuntimeRpcResult } from '../../../runtime/rpc/calls/runtime-rpc-result'
import {
  callEnvironmentEnvelope,
  withRuntimeRepoOwner
} from '../../runtime/client/web-runtime-calls'
import {
  getClientForEnvironment,
  invalidateRuntimeWorktreeCaches,
  requireActiveEnvironment
} from '../../runtime/client/web-runtime-session'

export function createPadorcaCloneApi(): Pick<
  PreloadApi['repos'],
  'clone' | 'onCloneProgress' | 'cloneAbort'
> {
  const listeners = new Set<(progress: { phase: string; percent: number }) => void>()
  let cancel: (() => Promise<void>) | undefined
  return {
    onCloneProgress: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    cloneAbort: async () => cancel?.(),
    clone: async (args) => {
      if (cancel) {
        throw new Error('A clone is already in progress.')
      }
      const environment = requireActiveEnvironment()
      const revision = environment.pairingRevision ?? environment.createdAt
      const client = getClientForEnvironment(environment)
      const operationId = createNonSecureContextUuid()
      const controller = new AbortController()
      const { signal } = controller
      let dispatched = false
      cancel = async () => {
        controller.abort()
        if (dispatched) {
          await callEnvironmentEnvelope(
            environment.id,
            'repo.cloneCancel',
            { operationId },
            15_000,
            revision
          ).catch(() => undefined)
        }
      }
      try {
        // The subscription may be replayed after reconnect. Only the unary RPC may start a clone.
        await client.subscribe(
          'repo.cloneProgress',
          { operationId },
          {
            onResponse: (response) => {
              if (!response.ok || signal.aborted) {
                return
              }
              const data = response.result
              if (
                data &&
                typeof data === 'object' &&
                'phase' in data &&
                typeof data.phase === 'string' &&
                'percent' in data &&
                typeof data.percent === 'number'
              ) {
                for (const listener of listeners) {
                  listener({ phase: data.phase, percent: data.percent })
                }
              }
            }
          },
          { signal }
        )
        signal.throwIfAborted()
        const reply = await callEnvironmentEnvelope<{ repo: Repo } | { cancelled: true }>(
          environment.id,
          'repo.cloneCancellable',
          { ...args, operationId },
          30_000,
          revision,
          undefined,
          undefined,
          {
            signal,
            responseTimeoutMs: 10 * 60_000,
            onDispatched: () => {
              dispatched = true
            }
          }
        )
        const result = unwrapRuntimeRpcResult(reply)
        if ('cancelled' in result) {
          throw new Error('Clone cancelled.')
        }
        return withRuntimeRepoOwner(result.repo, toRuntimeExecutionHostId(environment.id))
      } finally {
        controller.abort()
        cancel = undefined
        invalidateRuntimeWorktreeCaches()
      }
    }
  }
}
