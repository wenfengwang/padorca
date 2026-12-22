import { defaultAgentChatLabel } from '../../../shared/agent-session/conversation-naming/agent-session-chat-label'
import type {
  AiVaultListResult,
  AiVaultSession
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import { createAiVaultScopeCwdMatcher } from '../../../shared/ai-vault/scanning/ai-vault-scope-cwd-match'
import {
  requestedAiVaultSessionDepth,
  truncateAiVaultListResult
} from '../../../shared/ai-vault/scanning/ai-vault-session-depth'
import { buildOrcaJournalSessionPath } from '../../../shared/ai-vault/session-display/orca-journal-session-path'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import { AiVaultListSessionsParams } from '../../../shared/rpc-contract/ai-vault/ai-vault-params'
import { conditionalAiVaultListResult } from '../../ai-vault/listing/session-list-fingerprint'
import type { RuntimeContext } from '../context'
import { params, parse } from '../workspace/sandbox'
import { nativeAgent, sessionTabs } from './access'
import { inventory, titleOf } from './inventory'

export async function listWorkspaceHistory(
  ctx: RuntimeContext,
  value: unknown
): Promise<AiVaultListResult> {
  const request = parse(AiVaultListSessionsParams, params(ctx, value))
  const executionHostId = toRuntimeExecutionHostId(ctx.agentId)
  const { sessions, workspaces, workspaceBySession } = await inventory(ctx)
  const aliases = sessionTabs(ctx)
  const byId = new Map(workspaces.map((item) => [item.id, item]))
  const inScope = request.scopeOnly ? createAiVaultScopeCwdMatcher(request.scopePaths ?? []) : null
  const rows: AiVaultSession[] = []
  for (const session of sessions) {
    const worktree = byId.get(workspaceBySession.get(session.id) ?? '')
    const agent = nativeAgent(session.harness, ctx.clientCapabilities)
    if (!worktree || !agent || (inScope && !inScope(worktree.path))) {
      continue
    }
    const sessionId = aliases.get(session.id)?.native_id ?? session.id
    const filePath = buildOrcaJournalSessionPath('paddock', sessionId)
    const { summary } = session
    rows.push({
      id: `${executionHostId}:${agent}:${sessionId}:${filePath}`,
      executionHostId,
      agent,
      sessionId,
      structuredSession: { sessionId, workspaceId: worktree.id },
      title: titleOf(session) ?? defaultAgentChatLabel(agent),
      cwd: worktree.path,
      branch: worktree.branch.replace(/^refs\/heads\//, '') || null,
      model: session.config.model ?? null,
      filePath,
      codexHome: null,
      createdAt: session.createdAt,
      updatedAt: summary.lastActivityAt,
      modifiedAt: summary.lastActivityAt,
      messageCount: Math.max(summary.turns ?? 0, summary.lastTurn ? 1 : 0),
      totalTokens: 0,
      previewMessages: [],
      queuedMessageCount: summary.queued,
      subagentTranscriptCount: 0,
      resumeCommand: '',
      subagent: null
    })
  }
  rows.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
  const result = truncateAiVaultListResult(
    { sessions: rows, issues: [], scannedAt: new Date().toISOString() },
    requestedAiVaultSessionDepth(request),
    request.scopePaths
  )
  return conditionalAiVaultListResult(
    result,
    request.unlimited ? undefined : request.afterFingerprint,
    request.force
  )
}
