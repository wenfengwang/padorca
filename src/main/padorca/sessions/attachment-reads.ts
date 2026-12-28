import { createHash } from 'node:crypto'
import type { Attachment, SystemMessage, UserTextMessage } from '@paddockai/server'
import { sanitizeAgentSessionAttachmentName } from '../../../shared/agent-session/agent-session-attachments'
import { PADORCA_ATTACHMENT_MAX_BYTES as MAX_FILE } from '../../../shared/agent-session/padorca-attachment-limits'
import type { AttachmentTextRequest } from '../../../shared/attachment-text/attachment-text-source'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../shared/file-content/file-range-read'
import { formatNativeChatFileReference } from '../../../shared/native-chat/input/composer/agent-image-paste'
import { agentInlineImageMimeType } from '../../../shared/native-chat/input/composer/agent-inline-image-types'
import { RuntimeError, type RuntimeContext } from '../context'
import { scope } from '../workspace/sandbox'
import { openChat } from './access'
import { ROOT, missing, staged } from './attachments'

// Only SDK history can issue a reference. Neither virtual path is a filesystem address.
type Recorded = { owner: string; sessionId: string; messageId: string; file: Attachment }
const recorded = new Map<string, Recorded>()

export function inputBlocks(
  ctx: RuntimeContext,
  sessionId: string,
  message: SystemMessage | UserTextMessage
) {
  const text = [message.text]
  const images: { type: 'image-ref'; path: string }[] = []
  for (const file of ('attachments' in message && message.attachments) || []) {
    const owner = scope(ctx)
    const key = JSON.stringify([owner, sessionId, message.id, file.name, file.sha256])
    const hex = createHash('sha256').update(key).digest('hex')
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
    const path = `${ROOT}/${id}/${sanitizeAgentSessionAttachmentName(file.name)}`
    recorded.delete(path)
    if (recorded.size >= 16_384) {
      recorded.delete(recorded.keys().next().value ?? '')
    }
    recorded.set(path, { owner, sessionId, messageId: message.id, file })
    if (agentInlineImageMimeType(path)) {
      images.push({ type: 'image-ref', path })
    } else {
      text.push(formatNativeChatFileReference(path))
    }
  }
  const content = text.filter(Boolean).join('\n')
  return [
    ...(content || !images.length ? [{ type: 'text' as const, text: content }] : []),
    ...images
  ]
}

function source(ctx: RuntimeContext, path: string) {
  const upload = staged(ctx, path)
  if (upload?.sha256) {
    return { size: upload.data.length, snapshot: upload.sha256, data: upload.data }
  }
  const entry = recorded.get(path)
  if (!entry || entry.owner !== scope(ctx)) {
    missing()
  }
  return { size: entry.file.size, snapshot: entry.file.sha256, entry }
}

async function readBytes(
  ctx: RuntimeContext,
  file: ReturnType<typeof source>,
  offset: number,
  length: number
) {
  const end = Math.min(file.size, offset + length)
  if (offset > file.size || file.size > MAX_FILE || (offset === file.size && offset !== 0)) {
    missing()
  }
  if (file.data) {
    return file.data.subarray(offset, end)
  }
  const { sessionId, messageId, file: attachment } = file.entry
  const chat = await openChat(ctx, sessionId)
  const range = end > offset ? { start: offset, end: end - 1 } : undefined
  const bytes = await chat.handle.readAttachment(
    messageId,
    attachment.name,
    { range },
    { signal: ctx.signal }
  )
  if (
    bytes.size !== file.size ||
    bytes.data.length !== end - offset ||
    (bytes.range
      ? bytes.range.start !== offset || bytes.range.end !== end - 1
      : bytes.data.length !== file.size)
  ) {
    missing()
  }
  return Buffer.from(bytes.data)
}

export async function readUploadChunk(ctx: RuntimeContext, request: AttachmentTextRequest) {
  const file = source(ctx, request.path)
  if (request.expectedSnapshot && request.expectedSnapshot !== file.snapshot) {
    missing()
  }
  const bytes = await readBytes(ctx, file, request.offset, request.length)
  return {
    snapshot: file.snapshot,
    size: file.size,
    contentBase64: bytes.toString('base64'),
    bytesRead: bytes.length,
    eof: request.offset + bytes.length === file.size
  }
}

export async function readUpload(ctx: RuntimeContext, { path }: { path: string }) {
  const file = source(ctx, path)
  const mimeType = agentInlineImageMimeType(path)
  if (!mimeType) {
    missing()
  }
  if (file.size > MAX_FILE_RANGE_READ_BYTES) {
    throw new RuntimeError('file_too_large', 'file_too_large')
  }
  const bytes = await readBytes(ctx, file, 0, file.size)
  return { content: bytes.toString('base64'), isImage: true, isBinary: true, mimeType }
}
