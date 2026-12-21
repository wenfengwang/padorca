import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import { projectAgentLaunchSettings } from '../../../shared/agent-launch/choices/agent-launch-settings'
import { hostNativeChatDefaults } from '../../../shared/native-chat/settings/native-chat-providers'
import { getDefaultSettings, getDefaultUIState } from '../../../shared/orca-profiles/constants'
import { normalizeFeatureInteractions } from '../../../shared/feature-education/interactions/feature-interactions'
import { omitPairingLocalUiFields } from '../../../shared/remote-runtime/pairing/pairing-local-ui-fields'
import {
  SettingsUpdate,
  PRBotAuthorOverrideUpdate
} from '../../../shared/rpc-contract/client-ui/client-settings-params'
import {
  FeatureInteractionIdParam,
  UiUpdate
} from '../../../shared/rpc-contract/client-ui/client-ui-params'
import { applyPRBotAuthorOverride } from '../../../shared/source-control/review-comments/pr-bot-author-overrides'
import { normalizeWorktreeVisibilityDefaults } from '../../../shared/worktree/visibility/external-worktree-visibility'
import { formatZodError } from '../../runtime/rpc/rpc-argument-errors'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { publishClientEvent } from './tab-changes'

export function initBootstrap(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_preferences (
    user_id TEXT NOT NULL, project_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    kind TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY(user_id, project_id, agent_id, kind)
  ) STRICT`)
}

type Kind = 'settings' | 'ui'

function load(ctx: RuntimeContext, kind: Kind): unknown {
  const row = ctx.db
    .prepare(`SELECT value FROM padorca_preferences
    WHERE user_id=? AND project_id=? AND agent_id=? AND kind=?`)
    .get(ctx.userId, ctx.projectId, ctx.agentId, kind)
  return typeof row?.value === 'string' ? JSON.parse(row.value) : {}
}

function store(ctx: RuntimeContext, kind: Kind, value: unknown): void {
  ctx.signal.throwIfAborted()
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json) > 2 * 1024 * 1024) {
    throw new RuntimeError('invalid_argument', 'invalid_argument')
  }
  ctx.db
    .prepare(`INSERT INTO padorca_preferences (user_id,project_id,agent_id,kind,value)
    VALUES (?,?,?,?,?) ON CONFLICT (user_id,project_id,agent_id,kind) DO UPDATE SET value=excluded.value`)
    .run(ctx.userId, ctx.projectId, ctx.agentId, kind, json)
}

const hostedSettings = SettingsUpdate.unwrap()
  .pick({
    compactWorktreeCards: true,
    experimentalNewWorktreeCardStyle: true,
    experimentalWorktreeCardV2: true,
    worktreeCardDetailsRow: true,
    worktreeVisibilityDefaults: true,
    prBotAuthorOverrides: true
  })
  .strict()

const defaults = getDefaultSettings('~')
// Only project selection: desktop permissions and launch choices would synthesize CLI flags.
const agentSelection = {
  defaultTuiAgent: defaults.defaultTuiAgent,
  disabledTuiAgents: defaults.disabledTuiAgents
}

function settings(ctx: RuntimeContext) {
  return {
    compactWorktreeCards: defaults.compactWorktreeCards,
    experimentalNewWorktreeCardStyle: defaults.experimentalNewWorktreeCardStyle,
    experimentalWorktreeCardV2: defaults.experimentalWorktreeCardV2,
    worktreeCardDetailsRow: defaults.worktreeCardDetailsRow !== false,
    worktreeCardStyleInSettings: defaults.worktreeCardStyleInSettings === true,
    skillsPageAvailable: defaults.skillsPageAvailable === true,
    worktreeVisibilityDefaults: defaults.worktreeVisibilityDefaults,
    prBotAuthorOverrides: defaults.prBotAuthorOverrides,
    ...hostedSettings.parse(load(ctx, 'settings'))
  }
}

function updateSettings(ctx: RuntimeContext, updates: z.infer<typeof hostedSettings>) {
  const stored = hostedSettings.parse(load(ctx, 'settings'))
  const next = { ...stored, ...updates }
  if (updates.worktreeVisibilityDefaults) {
    next.worktreeVisibilityDefaults = {
      ...stored.worktreeVisibilityDefaults,
      ...(normalizeWorktreeVisibilityDefaults(updates.worktreeVisibilityDefaults) ??
        defaults.worktreeVisibilityDefaults)
    }
  }
  store(ctx, 'settings', next)
  publishClientEvent(ctx, { type: 'settingsChanged', keys: Object.keys(updates) })
  return { settings: settings(ctx) }
}

function readUi(ctx: RuntimeContext) {
  return omitPairingLocalUiFields({ ...getDefaultUIState(), ...UiUpdate.parse(load(ctx, 'ui')) })
}

function updateUi(ctx: RuntimeContext, patch: unknown) {
  const updates = UiUpdate.safeParse(patch)
  if (!updates.success) {
    throw new RuntimeError('invalid_argument', formatZodError(updates.error))
  }
  if (updates.data.trustedOrcaHooks && Object.keys(updates.data.trustedOrcaHooks).length) {
    throw new RuntimeError('forbidden', 'forbidden')
  }
  store(ctx, 'ui', {
    ...UiUpdate.parse(load(ctx, 'ui')),
    ...omitPairingLocalUiFields(updates.data)
  })
  return { ui: readUi(ctx) }
}

export const preferenceCalls: Record<string, RuntimeCall> = {
  'settings.get': async (ctx) => ({
    settings: {
      ...settings(ctx),
      ...agentSelection,
      nativeChatDefaults: hostNativeChatDefaults(defaults, true)
    }
  }),
  'settings.update': async (ctx, params) => {
    const result = hostedSettings.safeParse(params)
    if (!result.success) {
      throw new RuntimeError('invalid_argument', formatZodError(result.error))
    }
    return updateSettings(ctx, result.data)
  },
  'settings.updatePRBotAuthorOverride': async (ctx, params) => {
    const input = PRBotAuthorOverrideUpdate.safeParse(params)
    if (!input.success) {
      throw new RuntimeError('invalid_argument', formatZodError(input.error))
    }
    return updateSettings(ctx, {
      prBotAuthorOverrides: applyPRBotAuthorOverride(
        settings(ctx).prBotAuthorOverrides,
        input.data.author,
        input.data.isBot
      )
    })
  },
  'settings.getAgentLaunch': async () => ({ settings: projectAgentLaunchSettings(agentSelection) }),
  'ui.get': async (ctx) => ({ ui: readUi(ctx) }),
  'ui.set': async (ctx, params) => updateUi(ctx, params),
  'ui.recordFeatureInteraction': async (ctx, params) => {
    const result = FeatureInteractionIdParam.safeParse(params)
    if (!result.success) {
      throw new RuntimeError('invalid_argument', formatZodError(result.error))
    }
    const id = result.data
    const interactions = normalizeFeatureInteractions(readUi(ctx).featureInteractions)
    const previous = interactions[id]
    interactions[id] = {
      firstInteractedAt: previous?.firstInteractedAt ?? Date.now(),
      interactionCount: (previous?.interactionCount ?? 0) + 1
    }
    return updateUi(ctx, { featureInteractions: interactions })
  }
}
