import type { PreloadApi } from '../../../../../preload/api-types'
import type { GitWorktreeInfo } from '../../../../../shared/worktree/types'
import type { RemoveWorktreeResult } from '../../../../../shared/worktree/create-types'
import { worktreeRemovalReplyTimeoutMs } from '../../../../../shared/worktree/removal/archive-hook-removal-gate'
import { toRuntimeWorktreeSelector } from '../../../runtime/rpc/targets/runtime-worktree-selector'
import { callRuntimeResult } from '../../runtime/client/web-runtime-calls'
import {
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { isPadorca } from '../../padorca/mode'
import {
  invalidateRuntimeWorktreeCaches,
  requireActiveEnvironment
} from '../../runtime/client/web-runtime-session'

function removalHost(hostId?: ExecutionHostId) {
  if (isPadorca && hostId === toRuntimeExecutionHostId(requireActiveEnvironment().id)) {
    return {}
  }
  return hostId ? { hostId } : {}
}

type WebWorktreesApi = NonNullable<Partial<PreloadApi>['worktrees']>

export function createWebWorktreeRemovalCalls(): Pick<
  WebWorktreesApi,
  'previewNestedRemoval' | 'remove'
> {
  return {
    previewNestedRemoval: ({ worktreeId, hostId }) =>
      callRuntimeResult<GitWorktreeInfo[]>('worktree.previewNestedRemoval', {
        worktree: toRuntimeWorktreeSelector(worktreeId),
        ...removalHost(hostId)
      }),
    remove: async ({
      worktreeId,
      hostId,
      force,
      approvedNestedWorktrees,
      allowUnverifiedPtyStop,
      allowFailedArchiveHook,
      skipArchive,
      requireMissingCheckout
    }) => {
      invalidateRuntimeWorktreeCaches()
      return callRuntimeResult<RemoveWorktreeResult>(
        'worktree.rm',
        {
          worktree: toRuntimeWorktreeSelector(worktreeId),
          ...removalHost(hostId),
          force,
          ...(approvedNestedWorktrees ? { approvedNestedWorktrees } : {}),
          // Forward Force Delete waiver or paired clients stay wedged (#11960).
          allowUnverifiedPtyStop,
          ...(allowFailedArchiveHook === true ? { allowFailedArchiveHook: true } : {}),
          ...(requireMissingCheckout === true ? { requireMissingCheckout: true } : {}),
          runHooks: skipArchive !== true
        },
        // Why: the host replies once Git has deleted the checkout, past the default 30 s budget.
        worktreeRemovalReplyTimeoutMs(skipArchive !== true, approvedNestedWorktrees?.length)
      )
    }
  }
}
