import type { DatabaseSync } from 'node:sqlite'
import type { AgentHandle, Paddock } from '@paddockai/server'
import type { RuntimeCapability } from '../../shared/remote-runtime/protocol/protocol-version'

export type RuntimeContext = {
  userId: string
  projectId: string
  agentId: string
  agent: AgentHandle
  paddock: Paddock
  db: DatabaseSync
  signal: AbortSignal
  clientCapabilities?: readonly RuntimeCapability[]
  authorize(signal: AbortSignal): Promise<void>
}

export type RuntimeCall = (ctx: RuntimeContext, params: unknown) => Promise<unknown>

export type RuntimeStream = (
  ctx: RuntimeContext,
  params: unknown,
  emit: (value: unknown) => void,
  onBinary: (receive: (bytes: Uint8Array) => void) => void
) => Promise<void>

export class RuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}
