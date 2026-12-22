import {
  AGENT_SESSION_ATTACHMENT_MAX_BYTES,
  isAgentSessionAttachmentStorePath
} from '../../../../shared/agent-session/agent-session-attachments'
import {
  PADORCA_ATTACHMENT_MAX_BYTES,
  PADORCA_ATTACHMENTS_MAX_COUNT,
  PADORCA_ATTACHMENTS_MAX_TOTAL_BYTES
} from '../../../../shared/agent-session/padorca-attachment-limits'
import { nativeChatAttachmentDisplay } from '../../../../shared/native-chat/attachments/native-chat-text-attachment-references'
import { translate } from '@/i18n/i18n'
import {
  isBrowserAttachmentFileToken,
  readBrowserAttachmentFile
} from '@/lib/files/drop/browser-attachment-files'
import { isPadorca } from './mode'

export const chatAttachmentMaxBytes = isPadorca
  ? PADORCA_ATTACHMENT_MAX_BYTES
  : AGENT_SESSION_ATTACHMENT_MAX_BYTES

export function padorcaAttachmentNotice(
  text: string,
  images: readonly { path: string }[]
): string | null {
  if (!isPadorca) {
    return null
  }
  const { paths } = nativeChatAttachmentDisplay(
    text,
    (path) => isBrowserAttachmentFileToken(path) || isAgentSessionAttachmentStorePath(path)
  )
  const files = new Set([...paths, ...images.map((image) => image.path)])
  let total = 0
  for (const path of files) {
    const size = readBrowserAttachmentFile(path)?.size ?? 0
    total += size
    if (
      size > chatAttachmentMaxBytes ||
      total > PADORCA_ATTACHMENTS_MAX_TOTAL_BYTES ||
      files.size > PADORCA_ATTACHMENTS_MAX_COUNT
    ) {
      return translate(
        'components.native-chat.composer.attachmentLimits',
        'Attach up to {{maxFiles}} files per message ({{perFile}} MiB each, {{total}} MiB total).',
        {
          maxFiles: PADORCA_ATTACHMENTS_MAX_COUNT,
          perFile: chatAttachmentMaxBytes / (1024 * 1024),
          total: PADORCA_ATTACHMENTS_MAX_TOTAL_BYTES / (1024 * 1024)
        }
      )
    }
  }
  return null
}
