import type { TerminalConnection } from '@paddockai/server'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  TERMINAL_MULTIPLEX_MAX_ACTIVE_STREAMS_PER_CONNECTION,
  TERMINAL_MULTIPLEX_STREAM_LIMIT_ERROR
} from '../../../shared/terminal/stream/terminal-multiplex-flow-control'
import {
  decodeTerminalStreamFrame,
  decodeTerminalStreamJson,
  encodeTerminalStreamFrame,
  encodeTerminalStreamJson,
  encodeTerminalStreamText,
  TerminalStreamOpcode as Op
} from '../../../shared/terminal/stream/terminal-stream-protocol'
import { publishTabsChanged } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeStream } from '../context'
import { invalid, params, parse, selector } from './sandbox'
import { ownedTerminal, viewport } from './terminals'

const subscribe = lazyZodSchema(() =>
  z.object({
    streamId: z.int().positive().max(0xffffffff),
    terminal: selector,
    viewport: viewport.optional()
  })
)

type Slot = {
  stop: AbortController
  connection?: TerminalConnection
  open: boolean
  size?: z.infer<typeof viewport>
}

export const multiplex: RuntimeStream = async (ctx, value, emit, onBinary) => {
  params(ctx, value)
  const slots = new Map<number, Slot>()
  const send = (
    streamId: number,
    opcode: Op,
    payload: Uint8Array = new Uint8Array(),
    seq = 0
  ): void => {
    emit(encodeTerminalStreamFrame({ streamId, opcode, seq, payload }))
  }
  const release = (id: number): void => {
    const slot = slots.get(id)
    slots.delete(id)
    slot?.stop.abort()
    slot?.connection?.close()
  }
  const attach = async ({ streamId, terminal, viewport: size }: z.infer<typeof subscribe>) => {
    if (slots.size >= TERMINAL_MULTIPLEX_MAX_ACTIVE_STREAMS_PER_CONNECTION) {
      emit({ type: 'error', streamId, message: TERMINAL_MULTIPLEX_STREAM_LIMIT_ERROR })
      emit({ type: 'end', streamId, verdict: 'unverifiable' })
      return
    }
    const slot: Slot = { stop: new AbortController(), open: false, size }
    slots.set(streamId, slot)
    const signal = AbortSignal.any([slot.stop.signal, ctx.signal])
    let exited = false
    try {
      await ctx.authorize(signal)
      const current = await ownedTerminal({ ...ctx, signal }, terminal)
      signal.throwIfAborted()
      slot.size ??= { cols: current.terminal.cols, rows: current.terminal.rows }
      const connection = ctx.agent.terminals.attach(terminal, { signal })
      slot.connection = connection
      let decoder = new TextDecoder()
      let seq = 0
      const output = (text: string) => {
        if (!text) {
          return
        }
        seq += text.length
        send(streamId, Op.Output, encodeTerminalStreamText(text), seq)
      }
      for await (const event of connection) {
        if (signal.aborted) {
          break
        }
        if (event.kind === 'connection') {
          slot.open = event.state === 'open'
          if (!slot.open) {
            send(streamId, Op.WriteUnavailable)
            continue
          }
          decoder = new TextDecoder()
          const { cols, rows } = slot.size
          connection.resize(cols, rows)
          emit({ type: 'subscribed', streamId, terminal, cols, rows })
          // The SDK replays scrollback as ordered output immediately after each open.
          send(
            streamId,
            Op.SnapshotStart,
            encodeTerminalStreamJson({ kind: 'scrollback', cols, rows, seq })
          )
          send(streamId, Op.SnapshotEnd)
        } else if (event.kind === 'output') {
          output(decoder.decode(event.data, { stream: true }))
        } else {
          output(decoder.decode())
          exited = true
          publishTabsChanged(ctx)
          break
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        emit({
          type: 'error',
          streamId,
          message: error instanceof RuntimeError ? error.message : 'Terminal connection failed.'
        })
      }
    } finally {
      if (slots.get(streamId) === slot) {
        release(streamId)
        emit({ type: 'end', streamId, verdict: exited ? 'exited' : 'unverifiable' })
      }
    }
  }
  onBinary((bytes) => {
    const frame = decodeTerminalStreamFrame(bytes)
    if (!frame || frame.payload.byteLength > 1024 * 1024) {
      invalid('Invalid terminal frame.')
    }
    const { streamId, opcode, payload } = frame
    if (streamId === 0 && opcode === Op.Subscribe) {
      const request = parse(subscribe, decodeTerminalStreamJson(payload))
      if (slots.has(request.streamId)) {
        invalid('Duplicate terminal stream.')
      }
      void attach(request)
      return
    }
    const slot = slots.get(streamId)
    if (!slot || ctx.signal.aborted) {
      return
    }
    switch (opcode) {
      case Op.Unsubscribe:
        release(streamId)
        return
      case Op.Input:
        if (!slot.open || !slot.connection) {
          send(streamId, Op.WriteUnavailable)
          return
        }
        slot.connection.write(payload)
        return
      case Op.Resize:
      case Op.ClaimViewport: {
        const size = parse(viewport, decodeTerminalStreamJson(payload))
        if (size.cols !== slot.size?.cols || size.rows !== slot.size.rows) {
          slot.size = size
          if (slot.open) {
            slot.connection?.resize(size.cols, size.rows)
          }
        }
        return
      }
      case Op.SnapshotRequest: {
        const { requestId } = parse(
          z.object({ requestId: z.int().optional() }),
          decodeTerminalStreamJson(payload) ?? {}
        )
        send(
          streamId,
          Op.SnapshotStart,
          encodeTerminalStreamJson({
            requestId,
            unavailable: 'no-serializable-buffer',
            truncated: true
          })
        )
        send(streamId, Op.SnapshotEnd)
        break
      }
      case Op.Ack:
        break
      case Op.Output:
      case Op.SnapshotStart:
      case Op.SnapshotChunk:
      case Op.SnapshotEnd:
      case Op.Resized:
      case Op.Error:
      case Op.Subscribe:
      case Op.Metadata:
      case Op.OutputSpan:
      case Op.SetOutputPaused:
      case Op.WriteUnavailable:
      case Op.InputAck:
      case Op.PausedOutputDropped:
      case Op.SetOutputCadence:
        invalid('Unsupported terminal frame.')
    }
  })
  try {
    emit({ type: 'ready' })
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) {
        resolve()
      } else {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true })
      }
    })
  } finally {
    for (const id of slots.keys()) {
      release(id)
    }
  }
}
