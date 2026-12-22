import { padorcaPermissionChoices, workspaceLabel } from '@/web/padorca/permission-copy'
import { translate } from '@/i18n/i18n'
import { AGENT_CHAT_PERMISSION_MODE_OPTION_ID } from '../../../../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
import type { StructuredAgentSessionOptionState } from '../../../../../../../shared/agent-session/options/structured-agent-session-options'
import type { SessionOptionDescriptor } from '../../../../../../../shared/native-chat/input/native-chat-session-options'
import {
  nativeChatPermissionModeLabel,
  nativeChatPermissionPickerTitle
} from '../controls/native-chat-permission-mode-labels'

/** Once attached, only the host's answer can name a saved or running permission, not the optimistic overlay. */
export function padorcaPermissionSnapshot(
  snapshot: SessionOptionDescriptor[],
  state: StructuredAgentSessionOptionState,
  attached: boolean,
  pending: boolean
): SessionOptionDescriptor[] {
  const id = AGENT_CHAT_PERMISSION_MODE_OPTION_ID
  const agent = state.record.agent
  const choices = padorcaPermissionChoices(agent)
  const options = snapshot.filter((entry) => entry.id !== id)
  const seed = snapshot.find((entry) => entry.id === id)?.kind
  const desired = attached ? state.permissionMode : (seed?.currentValue ?? 'own')
  const currentValue = agent === 'pi' ? 'full-access' : choices.find((choice) => choice === desired)
  if (!currentValue && (attached || choices.length === 0)) {
    return options
  }
  const activeValue =
    agent === 'pi'
      ? 'full-access'
      : choices.find((choice) => choice === state.reportedPermissionMode)
  const unstarted = !attached || state.sessionNeverStarted === true
  const permission: SessionOptionDescriptor = {
    id,
    label: nativeChatPermissionPickerTitle(),
    category: 'mode',
    kind: {
      type: 'select',
      currentValue,
      settingsAgent: agent,
      choices: choices.map((value) => ({
        value,
        label: value === 'own' ? workspaceLabel(translate) : nativeChatPermissionModeLabel(value)
      }))
    },
    valueSource: activeValue
      ? activeValue === currentValue
        ? 'reported'
        : 'dispatched'
      : unstarted
        ? 'default'
        : 'unknown',
    activeValue,
    transport: 'agent-session',
    settable:
      choices.length > 1 &&
      !state.permissionModeReadOnly &&
      !pending &&
      (!attached || state.optionsAnswerPresent === true)
  }
  return [...options, permission]
}
