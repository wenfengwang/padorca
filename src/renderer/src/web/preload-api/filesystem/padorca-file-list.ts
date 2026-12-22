import type { PreloadApi } from '../../../../../preload/api-types'
import { callAbortableRuntimeEnvironment } from '../../../runtime/rpc/calls/abortable-runtime-environment-call'
import { unwrapRuntimeRpcResult } from '../../../runtime/rpc/calls/runtime-rpc-result'
import { toRuntimeWorktreeSelector } from '../../../runtime/rpc/targets/runtime-worktree-selector'
import { requireActiveEnvironment } from '../../runtime/client/web-runtime-session'
import { resolveRuntimeFilePath } from '../workspaces/web-runtime-worktree-catalog'

export async function listPadorcaFiles(
  args: Parameters<NonNullable<PreloadApi['fs']>['listFiles']>[0],
  listings: Map<string, AbortController>
): Promise<string[]> {
  const { requestToken, rootPath, searchQuery, maxResults } = args
  const environment = requireActiveEnvironment()
  const controller = new AbortController()
  if (requestToken) {
    listings.get(requestToken)?.abort()
    listings.set(requestToken, controller)
  }
  try {
    const file = await resolveRuntimeFilePath(rootPath)
    if (file.relativePath || args.connectionId) {
      throw new Error('Listing must target a workspace on the active host.')
    }
    const result = unwrapRuntimeRpcResult(
      await callAbortableRuntimeEnvironment(
        environment.id,
        searchQuery ? 'files.searchPaths' : 'files.listAll',
        {
          worktree: toRuntimeWorktreeSelector(file.worktree.id),
          includeIgnored: args.includeIgnored,
          followSymlinks: args.followSymlinks,
          excludePaths: args.excludePaths,
          ...(searchQuery
            ? { mode: 'quick-open', query: searchQuery, limit: Math.min(maxResults ?? 32, 32) }
            : { maxResults, candidatePaths: args.candidatePaths })
        },
        15_000,
        controller.signal,
        environment.pairingRevision ?? environment.createdAt,
        environment.runtimeId ?? undefined
      )
    )
    if (
      Array.isArray(result) &&
      result.every((entry): entry is string => typeof entry === 'string')
    ) {
      return result
    }
    if (
      searchQuery &&
      typeof result === 'object' &&
      result &&
      'files' in result &&
      Array.isArray(result.files)
    ) {
      return result.files.map((entry: unknown) => {
        if (
          typeof entry !== 'object' ||
          !entry ||
          !('relativePath' in entry) ||
          typeof entry.relativePath !== 'string'
        ) {
          throw new Error('Invalid workspace file result.')
        }
        return entry.relativePath
      })
    }
    throw new Error('Invalid workspace file listing.')
  } finally {
    if (requestToken && listings.get(requestToken) === controller) {
      listings.delete(requestToken)
    }
  }
}
