// @protected-copy scope=file
import type { Translate } from '@/i18n/use-translate'
import type { AgentChatPermissionChoice } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode'

export const padorcaPermissionAgents = ['claude', 'codex', 'pi'] as const

export function padorcaPermissionChoices(
  agent?: string | null
): readonly AgentChatPermissionChoice[] {
  if (agent === 'pi') {
    return ['full-access']
  }
  return !agent || agent === 'claude' || agent === 'codex' ? ['own', 'auto', 'full-access'] : []
}

export function workspaceLabel(t: Translate): string {
  return t('web.padorca.permissions.workspace', 'Workspace')
}

export function automaticReviewLabel(t: Translate): string {
  return t('web.padorca.permissions.auto', 'Automatic review')
}

export function padorcaPermissionDescription(
  choice: AgentChatPermissionChoice,
  agent: string | null | undefined,
  t: Translate
): string {
  switch (choice) {
    case 'own':
      return t(
        'web.padorca.permissions.workspaceDescription',
        'Writes are limited to the workspace. You won’t be asked for approval.'
      )
    case 'auto':
      return t(
        'web.padorca.permissions.autoDescription',
        'The agent reviews actions automatically without asking you for approval.'
      )
    case 'full-access':
      return agent === 'pi'
        ? t('web.padorca.permissions.pi', 'Pi only supports Full access.')
        : t(
            'web.padorca.permissions.fullAccessDescription',
            'Allows writes outside the workspace and runs commands without asking for approval.'
          )
    case 'ask':
    case 'accept-edits':
      return unsupportedPermissionLabel(t)
  }
}

export function unsupportedPermissionLabel(t: Translate): string {
  return t('web.padorca.permissions.unsupported', 'Unsupported. Choose another mode.')
}

export function unknownPermissionLabel(t: Translate): string {
  return t('web.padorca.permissions.unknown', 'Current permissions unknown')
}

export function permissionReportLabel(saved: string, active: string | null, t: Translate): string {
  return active
    ? t('web.padorca.permissions.report', 'Last reported: {{active}}. Selected: {{saved}}.', {
        active,
        saved
      })
    : t(
        'web.padorca.permissions.unconfirmed',
        'Selected: {{saved}}. Current permissions unknown.',
        {
          saved
        }
      )
}

export function permissionDefaultsDescription(t: Translate): string {
  return t(
    'web.padorca.permissions.defaults',
    'Set the default for new Claude and Codex chats. Pi only supports Full access.'
  )
}

export function yoloDescription(t: Translate): string {
  return t(
    'web.padorca.permissions.yolo',
    'Give Claude and Codex full access, including writes outside the workspace. Use only in projects you trust.'
  )
}

export function yoloHint(t: Translate): string {
  return t(
    'web.padorca.permissions.yoloHint',
    'Turning this off selects Workspace. Individual agent settings take precedence. Pi only supports Full access.'
  )
}

export function workspaceActionLabel(t: Translate, agent?: string): string {
  return agent
    ? t('web.padorca.permissions.useWorkspaceForAgent', 'Use Workspace for {{agent}}', { agent })
    : t('web.padorca.permissions.useWorkspace', 'Use Workspace')
}
