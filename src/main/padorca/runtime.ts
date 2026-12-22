import type { WebSocket } from 'ws'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import {
  AGENT_SESSION_TEXT_APPEND_RUNTIME_CAPABILITY,
  AGENT_SESSION_TOOL_OUTPUT_APPEND_RUNTIME_CAPABILITY
} from '../../shared/agent-session/capabilities/agent-session-runtime-capabilities'
import { isEndResult } from '../../shared/remote-runtime/control/remote-runtime-shared-control-protocol'
import {
  E2EE_V2_AES256GCM_RUNTIME_CAPABILITY,
  E2EE_V2_TOKEN_CAPABILITIES_RUNTIME_CAPABILITY
} from '../../shared/remote-runtime/pairing/device-key-capability'
import {
  prepareRemoteRuntimeRequest,
  releaseRemoteRuntimePreparedRequest,
  takeRemoteRuntimePreparedRequest,
  type RemoteRuntimePreparedRequest
} from '../../shared/remote-runtime/requests/remote-runtime-prepared-request-admission'
import { parseRemoteRuntimeJsonText } from '../../shared/remote-runtime/requests/remote-runtime-request-frames'
import { StatusGetParams } from '../../shared/rpc-contract/host-management/status-params'
import rpcMethods from '../runtime/rpc/callers/teammate-method-classes.json'
import type { RpcFailure, RpcSuccess } from '../runtime/rpc/core'
import { RuntimeBinaryMessageRouter } from '../runtime/rpc/server/runtime-binary-message-router'
import { injectDeviceScope } from '../runtime/rpc/server/runtime-rpc-device-scope-stamp'
import { limitRuntimeRpcReplySize } from '../runtime/rpc/server/runtime-rpc-reply-size-limit'
import type { RpcBinarySender } from '../runtime/rpc/transports/rpc-binary-sender'
import { RuntimeError, type RuntimeContext, type RuntimeCall, type RuntimeStream } from './context'
import type { RuntimePairing } from './pairing'
import { bootstrapCalls, bootstrapStreams } from './bootstrap'
import { createBotCalls } from './bots'
import { createSessionTabs } from './bootstrap/session-tabs'
import { sessionCalls, sessionStreams } from './sessions'
import { workspaceCalls, workspaceStreams } from './workspace'
import { attachRuntimeChannel } from './transport/channel'
import {
  streamEmitter,
  unsubscribe,
  unsubscribed,
  type ActiveRequest
} from './transport/subscriptions'

export { initBootstrap } from './bootstrap'

// The upstream method census limits error text only, never dispatch or permissions.
const publicMethodNames = new Set([
  ...rpcMethods.scoped,
  ...rpcMethods.filtered,
  ...rpcMethods.own,
  ...rpcMethods.refused
])

const transportCapabilities = [
  E2EE_V2_TOKEN_CAPABILITIES_RUNTIME_CAPABILITY,
  E2EE_V2_AES256GCM_RUNTIME_CAPABILITY,
  AGENT_SESSION_TEXT_APPEND_RUNTIME_CAPABILITY,
  AGENT_SESSION_TOOL_OUTPUT_APPEND_RUNTIME_CAPABILITY
]

const request = lazyZodSchema(() =>
  z.strictObject({
    id: z.string().min(1).max(256),
    method: z.string().min(1).max(128),
    deviceToken: z.unknown().optional(),
    params: z.unknown().optional(),
    orchestrationContractVersion: z.int().optional()
  })
)

type Pending = ActiveRequest & { preparedRequest: RemoteRuntimePreparedRequest | null }
type Reply = (response: string) => void

export function serveRuntime(
  socket: WebSocket,
  context: RuntimeContext,
  pairing: RuntimePairing
): void {
  if (
    !context.userId ||
    !context.projectId ||
    !context.agentId ||
    context.agent.id !== context.agentId
  ) {
    socket.close(4001, 'Unauthorized')
    return
  }
  attachRuntimeChannel(socket, context.signal, pairing, (channel, device, close) => {
    const tabs = createSessionTabs()
    const calls = new Map<string, RuntimeCall>(
      Object.entries({
        ...bootstrapCalls,
        ...tabs.calls,
        ...createBotCalls(context.signal),
        ...sessionCalls,
        ...workspaceCalls
      })
    )
    const streams = new Map<string, RuntimeStream>(
      Object.entries({
        ...bootstrapStreams,
        ...tabs.streams,
        ...sessionStreams,
        ...workspaceStreams
      })
    )
    const pending = new Map<string, Pending>()
    const binary = new RuntimeBinaryMessageRouter()
    const meta = { runtimeId: context.agentId }

    function finish(entry: Pending): void {
      pending.delete(entry.id)
      releaseRemoteRuntimePreparedRequest(entry)
      entry.controller.abort()
      entry.done.resolve()
    }

    function failure(id: string, code: string, message: string): RpcFailure {
      return { id, ok: false, error: { code, message }, _meta: meta }
    }

    async function dispatch(
      entry: Pending,
      reply: Reply,
      sendBinary: RpcBinarySender
    ): Promise<void> {
      const { id, method, params, controller } = entry
      const { signal } = controller
      const ctx = { ...context, signal, clientCapabilities: channel.capabilitySource.current }
      const stream = streams.get(method)
      const send = limitRuntimeRpcReplySize(id, reply, failure)
      const fail = (error: unknown): void => {
        if (!signal.aborted) {
          send(
            JSON.stringify(
              error instanceof RuntimeError
                ? failure(id, error.code, error.message)
                : failure(id, 'runtime_error', 'The host could not complete the request.')
            )
          )
          controller.abort()
        }
      }
      const respond = (result: unknown): boolean => {
        const frame: RpcSuccess = { id, ok: true, result, _meta: meta }
        if (stream) {
          frame.streaming = true
        }
        if (method === 'status.get') {
          if (
            !result ||
            typeof result !== 'object' ||
            !('runtimeId' in result) ||
            !('graphStatus' in result)
          ) {
            throw new Error('Invalid runtime status')
          }
          frame.result =
            StatusGetParams.parse(params).probe === true
              ? { runtimeId: result.runtimeId, graphStatus: result.graphStatus }
              : { ...result, pairedDeviceId: device.deviceId }
          return send(injectDeviceScope(JSON.stringify(frame), device.scope, transportCapabilities))
        }
        return send(JSON.stringify(frame))
      }
      const emit = (result: unknown): void => {
        if (signal.aborted) {
          return
        }
        if (result instanceof Uint8Array) {
          if (sendBinary(result, { compressible: true }) === false) {
            controller.abort()
          }
          return
        }
        // A multiplex end names one PTY, not the subscription carrying all of them.
        if (!respond(result) || (method !== 'terminal.multiplex' && isEndResult(result))) {
          controller.abort()
        }
      }
      try {
        await ctx.authorize(signal)
        signal.throwIfAborted()
        if (stream) {
          await stream(
            ctx,
            params,
            streamEmitter(entry, ctx.clientCapabilities, emit),
            (receive) => {
              const release = binary.registerRawMessage(device.deviceId, (bytes) => {
                try {
                  receive(bytes)
                } catch (error) {
                  fail(error)
                }
              })
              signal.addEventListener('abort', release, { once: true })
            }
          )
          emit({ type: 'end' })
          return
        }
        const stop = unsubscribe(entry, pending.values())
        const call = calls.get(method)
        if (!stop && !call) {
          throw new RuntimeError(
            'method_not_found',
            publicMethodNames.has(method) ? `Unknown method: ${method}` : 'Unknown method'
          )
        }
        const result = await (stop ?? call!(ctx, params))
        if (!signal.aborted) {
          respond(result)
        }
      } catch (error) {
        fail(error)
      } finally {
        if (signal.reason === unsubscribed && channel.authenticatedDevice) {
          respond({ type: 'end' })
        }
        finish(entry)
      }
    }

    channel.onBinaryMessage((bytes) => binary.dispatch(device.deviceId, bytes))
    channel.onMessage((plaintext, reply, sendBinary) => {
      let value: unknown
      try {
        value = parseRemoteRuntimeJsonText(plaintext)
      } catch {
        reply(JSON.stringify(failure('unknown', 'bad_request', 'Invalid JSON request')))
        return
      }
      const parsed = request.safeParse(value)
      if (!parsed.success) {
        const id =
          value &&
          typeof value === 'object' &&
          'id' in value &&
          typeof value.id === 'string' &&
          value.id.length <= 256
            ? value.id
            : undefined
        reply(
          JSON.stringify(
            failure(
              id || 'unknown',
              'bad_request',
              !id ? 'Missing request id' : 'Invalid RPC request'
            )
          )
        )
        return
      }
      const { id, method, params, deviceToken } = parsed.data
      if (deviceToken !== undefined && deviceToken !== device.deviceToken) {
        reply(JSON.stringify(failure(id, 'unauthorized', 'Device token mismatch')))
        return
      }
      if (pending.has(id)) {
        close(1008, 'Duplicate runtime request id.')
        return
      }
      let preparedRequest: RemoteRuntimePreparedRequest
      try {
        preparedRequest = prepareRemoteRuntimeRequest(pending, () => plaintext)
      } catch {
        reply(
          JSON.stringify(failure(id, 'resource_exhausted', 'Too many active runtime requests.'))
        )
        return
      }
      const entry: Pending = {
        id,
        method,
        params: params ?? {},
        preparedRequest,
        controller: new AbortController(),
        done: Promise.withResolvers<void>()
      }
      takeRemoteRuntimePreparedRequest(entry)
      pending.set(id, entry)
      void dispatch(entry, reply, sendBinary).catch(() => close(1011, 'Runtime connection failed.'))
    })
    return () => {
      for (const entry of pending.values()) {
        finish(entry)
      }
    }
  })
}
