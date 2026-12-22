import { createHash, randomUUID } from 'node:crypto'
import type { InputItem, SessionMessage } from '@paddockai/server'
import { lookup } from 'mime-types'
import type { z } from 'zod'
import {
  AGENT_SESSION_ATTACHMENTS_DIR_NAME,
  agentSessionAttachmentUploadIdOfPath,
  isAgentSessionAttachmentStorePath,
  sanitizeAgentSessionAttachmentName
} from '../../../shared/agent-session/agent-session-attachments'
import {
  PADORCA_ATTACHMENT_MAX_BYTES as MAX_FILE,
  PADORCA_ATTACHMENTS_MAX_COUNT as MAX_COUNT,
  PADORCA_ATTACHMENTS_MAX_TOTAL_BYTES as MAX_TOTAL
} from '../../../shared/agent-session/padorca-attachment-limits'
import { nativeChatAttachmentDisplay } from '../../../shared/native-chat/attachments/native-chat-text-attachment-references'
import { agentInlineImageMimeType } from '../../../shared/native-chat/input/composer/agent-inline-image-types'
import type {
  AttachmentUploadAppendParams,
  AttachmentUploadStartParams
} from '../../../shared/rpc-contract/structured-agent-session/agent-session-attachment-params'
import type { SendBody } from '../../../shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { RuntimeError, type RuntimeContext } from '../context'
import { scope } from '../workspace/sandbox'
import { conflict, unsupported } from './access'

const IDLE_MS = 15 * 60_000
export const ROOT = `/padorca/${AGENT_SESSION_ATTACHMENTS_DIR_NAME}`

type Upload = {
  id: string
  owner: string
  sessionId: string
  path: string
  name: string
  data: Buffer
  received: number | null
  sha256?: string
  messageId?: string
  sending?: boolean
  expiry: NodeJS.Timeout
}

const uploads = new Map<string, Upload>()

export function missing(): never {
  throw new RuntimeError(
    'invalid_argument',
    'This attachment is unavailable. Attach the file again.'
  )
}

function discard(id: string) {
  const upload = uploads.get(id)
  if (upload) {
    clearTimeout(upload.expiry)
    uploads.delete(id)
  }
}

export async function startUpload(
  ctx: RuntimeContext,
  params: z.infer<typeof AttachmentUploadStartParams>
) {
  if ('item' in params) {
    unsupported()
  }
  const { sessionId, byteLength } = params
  const owner = scope(ctx)
  if (byteLength > MAX_FILE) {
    throw new RuntimeError('invalid_argument', 'Chat attachments cannot exceed 20 MiB each.')
  }
  let total = byteLength
  let owned = byteLength
  let count = 0
  for (const upload of uploads.values()) {
    total += upload.data.length
    if (upload.owner === owner) {
      owned += upload.data.length
      count++
    }
  }
  if (uploads.size >= 128 || total > 4 * MAX_TOTAL || count >= 32 || owned > 2 * MAX_TOTAL) {
    throw new RuntimeError('resource_exhausted', 'Too many pending attachments. Try again later.')
  }
  const name = sanitizeAgentSessionAttachmentName(params.name.toWellFormed())
  const uploadId = randomUUID()
  uploads.set(uploadId, {
    id: uploadId,
    owner,
    sessionId,
    name,
    path: `${ROOT}/${uploadId}/${name}`,
    data: Buffer.alloc(byteLength),
    received: null,
    expiry: setTimeout(() => discard(uploadId), IDLE_MS).unref()
  })
  return { uploadId }
}

function ownedUpload(ctx: RuntimeContext, id: string) {
  const upload = uploads.get(id)
  return upload?.owner === scope(ctx) ? upload : missing()
}

export async function appendUpload(
  ctx: RuntimeContext,
  params: z.infer<typeof AttachmentUploadAppendParams>
) {
  const { uploadId, offset, contentBase64 } = params
  const upload = ownedUpload(ctx, uploadId)
  const bytes = Buffer.from(contentBase64, 'base64')
  if (
    upload.sha256 ||
    offset !== (upload.received ?? 0) ||
    offset + bytes.length > upload.data.length ||
    (!bytes.length && (upload.data.length || upload.received !== null)) ||
    bytes.toString('base64') !== contentBase64
  ) {
    throw new RuntimeError('invalid_argument', 'Invalid attachment chunk.')
  }
  bytes.copy(upload.data, offset)
  upload.received = offset + bytes.length
  upload.expiry.refresh()
  return { receivedBytes: upload.received }
}

export async function commitUpload(ctx: RuntimeContext, { uploadId }: { uploadId: string }) {
  const upload = ownedUpload(ctx, uploadId)
  if (upload.received !== upload.data.length) {
    throw new RuntimeError('invalid_argument', 'Attachment upload is incomplete.')
  }
  upload.sha256 ??= createHash('sha256').update(upload.data).digest('hex')
  upload.expiry.refresh()
  return { path: upload.path, name: upload.name, byteLength: upload.data.length }
}

export async function abortUpload(ctx: RuntimeContext, { uploadId }: { uploadId: string }) {
  if (uploads.has(uploadId) && !ownedUpload(ctx, uploadId).messageId) {
    discard(uploadId)
  }
  return { aborted: true }
}

export function staged(ctx: RuntimeContext, path: string) {
  const id = agentSessionAttachmentUploadIdOfPath(path)
  const upload = id && uploads.get(id)
  return upload && upload.owner === scope(ctx) && upload.path === path && upload.sha256
    ? upload
    : undefined
}

export function messageParts(body: z.infer<typeof SendBody>) {
  const [first] = body.blocks
  if (body.skills) {
    unsupported()
  }
  const { text, paths } = nativeChatAttachmentDisplay(
    first?.type === 'text' ? first.text : '',
    isAgentSessionAttachmentStorePath
  )
  const files = new Set(paths)
  for (const block of body.blocks) {
    if (block.type === 'text' && block === first) {
      continue
    }
    if (block.type !== 'image-ref' || !block.path || !agentInlineImageMimeType(block.path)) {
      unsupported()
    }
    files.add(block.path)
  }
  if (files.size > MAX_COUNT) {
    throw new RuntimeError('invalid_argument', 'A message can include up to 10 attachments.')
  }
  if (!files.size && !text.trim()) {
    throw new RuntimeError('invalid_argument', 'The message cannot be empty.')
  }
  return { text, paths: [...files] }
}

export function resolveUploads(
  ctx: RuntimeContext,
  sessionId: string,
  messageId: string,
  paths: string[]
) {
  const entries: { name: string; upload: Upload }[] = []
  let total = 0
  for (const path of paths) {
    const upload = staged(ctx, path)
    if (!upload) {
      if (!path.startsWith(`${ROOT}/`)) {
        missing()
      }
      return null
    }
    if (upload.sessionId !== sessionId) {
      missing()
    }
    if (upload.messageId && upload.messageId !== messageId) {
      conflict()
    }
    total += upload.data.length
    if (total > MAX_TOTAL) {
      throw new RuntimeError('invalid_argument', 'Attachments cannot exceed 32 MiB per message.')
    }
    let name = upload.name
    for (let n = 2; entries.some((entry) => entry.name === name); n++) {
      name = sanitizeAgentSessionAttachmentName(`${n}-${upload.name}`)
    }
    entries.push({ name, upload })
  }
  return entries
}

type Entries = NonNullable<ReturnType<typeof resolveUploads>>

export type PendingMessage = SessionMessage & { messageId: string; entries?: Entries | null }

export async function withUploads<T>(
  { messageId, text, metadata, entries = [] }: PendingMessage,
  send: (message: SessionMessage) => Promise<T>
) {
  if (!entries) {
    missing()
  }
  if (
    entries.some(
      ({ upload }) => upload.sending || (upload.messageId && upload.messageId !== messageId)
    )
  ) {
    conflict()
  }
  const files = entries.map(({ name, upload }) => {
    if (uploads.get(upload.id) !== upload) {
      missing()
    }
    return { name, mediaType: lookup(name) || 'application/octet-stream', data: upload.data }
  })
  for (const { upload } of entries) {
    upload.messageId = messageId
    upload.sending = true
    upload.expiry.refresh()
  }
  try {
    return await send({
      messageId,
      text,
      metadata,
      ...(files.length ? { attachments: files } : {})
    })
  } finally {
    for (const { upload } of entries) {
      upload.sending = false
    }
  }
}

export function confirmUploads(input: InputItem, paths: string[], entries: Entries | null) {
  if (
    input.attachments.length !== paths.length ||
    entries?.some(({ name, upload }, index) => {
      const file = input.attachments[index]
      return (
        file?.name !== name || file.size !== upload.data.length || file.sha256 !== upload.sha256
      )
    })
  ) {
    conflict()
  }
  for (const { upload } of entries ?? []) {
    discard(upload.id)
  }
}
