// @protected-copy scope=file
// What a permission choice does: a language pack must never misstate it.
import type { AgentPermissionChoice } from '../../../../../shared/agent-launch/permissions/tui-agent-permission-choice'
import { translate } from '../../../i18n/i18n'
import { isPadorca } from '@/web/padorca/mode'
import { unsupportedPermissionLabel, workspaceLabel } from '@/web/padorca/permission-copy'
import type { Translate } from '../../../i18n/use-translate'
import { nativeChatPermissionModeLabel } from '../../native-chat/session/options/controls/native-chat-permission-mode-labels'

/** Use chat-mode wording; own names the agent when available. */
export function agentPermissionChoiceLabel(
  choice: AgentPermissionChoice,
  agentLabel: string | null,
  t: Translate = translate
): string {
  if (isPadorca && (choice === 'ask' || choice === 'accept-edits')) {
    return unsupportedPermissionLabel(t)
  }
  if (choice !== 'own') {
    return nativeChatPermissionModeLabel(choice, t)
  }
  if (isPadorca) {
    return workspaceLabel(t)
  }
  return agentLabel
    ? t('settings.agents.permissionOwnAgent', "Use {{agent}}'s own settings", {
        agent: agentLabel
      })
    : t('settings.agents.permissionOwnAll', "Agents' own settings")
}
