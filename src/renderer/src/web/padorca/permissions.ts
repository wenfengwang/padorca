import {
  isAgentPermissionChoice,
  type AgentPermissionChoice,
  type AgentPermissionSettings
} from '../../../../shared/agent-launch/permissions/tui-agent-permission-choice'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'

// Orca used to persist Full access even when the user never chose it.
export function padorcaChatPermissions(
  stored: Partial<GlobalSettings>,
  saved: AgentPermissionSettings | undefined
): Required<AgentPermissionSettings> {
  const source = saved ?? stored
  const choice = (value: unknown): AgentPermissionChoice => {
    if (value === undefined) {
      return 'own'
    }
    if (!isAgentPermissionChoice(value)) {
      return 'ask'
    }
    return !saved && (value === 'full-access' || value === 'auto') ? 'own' : value
  }
  const overrides: Required<AgentPermissionSettings>['agentPermissionOverrides'] = {}
  for (const agent of ['claude', 'codex'] as const) {
    const override = source.agentPermissionOverrides?.[agent]
    if (override !== undefined) {
      overrides[agent] = choice(override)
    }
  }
  return {
    agentPermissionDefault: choice(
      source.agentPermissionDefault ?? (saved ? undefined : stored.nativeChatPermissionMode)
    ),
    agentPermissionOverrides: overrides
  }
}
