import type { RawData, WebSocket } from 'ws'
import { REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES } from '../../../shared/remote-runtime/remote-runtime-memory-limits'
import { E2EEChannel } from '../../runtime/rpc/mobile/e2ee/e2ee-channel'
import { createMobileE2EEOutboundMemoryBudget } from '../../runtime/rpc/mobile/e2ee/mobile-e2ee-outbound-memory-budget'
import type { E2EEAuthenticatedDevice } from '../../runtime/rpc/server/mobile-e2ee-authenticated-device'
import { RemoteRuntimeServerHeartbeat } from '../../runtime/rpc/transports/websocket/remote-runtime-server-heartbeat'
import type { RuntimePairing } from '../pairing'

const outboundMemoryBudget = createMobileE2EEOutboundMemoryBudget()

type Close = (code: number, reason: string) => void

function runtimeDevice(device: E2EEAuthenticatedDevice): boolean {
  return (
    device.scope === 'runtime' &&
    device.parentDeviceId === undefined &&
    device.botShare === undefined &&
    device.teammateView === undefined
  )
}

export function attachRuntimeChannel(
  socket: WebSocket,
  signal: AbortSignal,
  pairing: RuntimePairing,
  start: (channel: E2EEChannel, device: E2EEAuthenticatedDevice, close: Close) => () => void
): void {
  if (signal.aborted || socket.readyState !== socket.OPEN) {
    return
  }
  const heartbeat = new RemoteRuntimeServerHeartbeat(15_000)
  let stop: (() => void) | undefined
  const channel = new E2EEChannel(socket, {
    serverSecretKey: pairing.serverSecretKey,
    resolveAuthenticatedDevice: pairing.resolveAuthenticatedDevice,
    resolveAuthenticatedDeviceKey: pairing.resolveAuthenticatedDeviceKey,
    transportContext: { transport: 'direct' },
    outboundMemoryBudget,
    onReady: (ready, device) => {
      if (!runtimeDevice(device)) {
        close(4001, 'Unauthorized')
        return
      }
      stop = start(ready, device, close)
      heartbeat.track(socket)
      heartbeat.start(() => [socket])
    },
    onError: close
  })

  function pong(): void {
    heartbeat.notePong(socket)
  }

  function shutdown(): void {
    signal.removeEventListener('abort', shutdown)
    socket.off('message', receive)
    socket.off('pong', pong)
    socket.off('close', shutdown)
    socket.off('error', shutdown)
    heartbeat.stop()
    channel.destroy()
    stop?.()
    stop = undefined
  }

  function close(code: number, reason: string): void {
    shutdown()
    socket.close(code, reason)
  }

  function receive(raw: RawData, binary: boolean): void {
    if (channel.authenticatedDevice) {
      try {
        pairing.assertPaired()
      } catch {
        close(4001, 'Unauthorized')
        return
      }
    }
    try {
      const bytes = Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw)
      if (bytes.byteLength > REMOTE_RUNTIME_MAX_INBOUND_FRAME_BYTES) {
        close(1009, 'RPC request exceeds the maximum size')
        return
      }
      heartbeat.noteAlive(socket)
      channel.handleRawMessage(binary ? bytes : bytes.toString('utf8'))
    } catch {
      close(1011, 'Runtime connection failed.')
    }
  }

  signal.addEventListener('abort', shutdown, { once: true })
  socket.on('close', shutdown)
  socket.on('error', shutdown)
  socket.on('pong', pong)
  socket.on('message', receive)
}
