import { toRuntimeWorktreeSelector } from '../../../runtime/rpc/targets/runtime-worktree-selector'
import type { ConflictResolution } from '../../../../../shared/source-control/listing/source-control-entry-actions'
import { callRuntimeResult } from '../../runtime/client/web-runtime-calls'
import { isPadorca } from '../../padorca/mode'
import {
  resolveRuntimeFilePath,
  resolveRuntimeWorktreeByPath
} from '../workspaces/web-runtime-worktree-catalog'

export async function resolveGitPath(filePath: string, worktreePath: string) {
  return resolveRuntimeFilePath(
    isPadorca && !filePath.startsWith('/') ? `${worktreePath}/${filePath}` : filePath,
    worktreePath
  )
}

export async function mutateGitPath(
  method: string,
  worktreePath: string,
  filePath: string
): Promise<void> {
  const file = await resolveGitPath(filePath, worktreePath)
  await callRuntimeResult(method, {
    worktree: toRuntimeWorktreeSelector(file.worktree.id),
    filePath: file.relativePath
  })
}

export async function mutateGitPaths(
  method: string,
  worktreePath: string,
  filePaths: string[]
): Promise<void> {
  const worktree = await resolveRuntimeWorktreeByPath(worktreePath)
  await callRuntimeResult(method, { worktree: toRuntimeWorktreeSelector(worktree.id), filePaths })
}

export async function resolveGitConflict(
  worktreePath: string,
  filePath: string,
  resolution: ConflictResolution
): Promise<void> {
  const file = await resolveGitPath(filePath, worktreePath)
  await callRuntimeResult('git.resolveConflict', {
    worktree: toRuntimeWorktreeSelector(file.worktree.id),
    filePath: file.relativePath,
    resolution
  })
}
