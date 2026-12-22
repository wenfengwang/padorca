import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  FileCopy,
  FileDelete,
  FileMutationOpen,
  FileRename
} from '../../../shared/rpc-contract/filesystem/files-mutation-params'
import { publishClientEvent } from '../bootstrap/tab-changes'
import { program } from './file-sandbox'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { FILE_WRITE_REFUSED_CODE } from '../../../shared/file-write/file-write-disk-precondition'
import { folderIdOfSelector } from '../../../shared/workspace/identity/workspace-scope'
import { resolveCheckout, type Workspace } from './catalog'
import { childPath, invalid, params, parse, relativePath, run, scope } from './sandbox'

const reserved = [
  '.git',
  '.jj',
  '.paddock',
  '.orca',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.git-credentials',
  '.env',
  '.env.local',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa'
]

export function protectedName(name: string): boolean {
  return reserved.includes(name.toLowerCase()) || name.startsWith('.padorca-copy-')
}

export function workspacePath(raw: string, allowRoot = false): string {
  const path = relativePath(raw, allowRoot)
  if (!path.isWellFormed() || path.split('/').some(protectedName)) {
    invalid('This path is protected.')
  }
  return path
}

type FileOperation =
  | { operation: 'inspect' | 'createFile' | 'createDir'; source: string }
  | { operation: 'delete'; source: string; recursive: boolean }
  | { operation: 'rename' | 'copy'; source: string; destination: string }
  | { operation: 'search'; query: string; flags: string[]; globs: string[]; maxResults: number }
  | { operation: 'list'; includeIgnored: boolean; globs: string[] }

const inspection = lazyZodSchema(() =>
  z
    .object({
      isDirectory: z.boolean(),
      size: z.int().nonnegative(),
      mtime: z.number(),
      ctime: z.number(),
      writable: z.boolean()
    })
    .nullable()
)

export async function inspect(ctx: RuntimeContext, worktree: Workspace, path: string) {
  const { output } = await sandboxFiles(ctx, worktree, { operation: 'inspect', source: path })
  return parse(inspection, JSON.parse(output))
}

export function fileChanged(ctx: RuntimeContext, worktree: Workspace) {
  publishClientEvent(ctx, {
    type: 'gitStatusChanged',
    repoId: worktree.repoId,
    worktreeIds: [worktree.id]
  })
  return { ok: true }
}

function mutate(operation: 'rename' | 'copy' | 'delete' | 'createDir' | 'createFile'): RuntimeCall {
  return async (ctx, value) => {
    const p = params(ctx, value)
    const { worktree } = await resolveCheckout(ctx, p.worktree)
    if (operation === 'rename' || operation === 'copy') {
      const paths =
        operation === 'rename' ? parse(FileRename.strict(), p) : parse(FileCopy.strict(), p)
      const source = workspacePath(
        'oldRelativePath' in paths ? paths.oldRelativePath : paths.sourceRelativePath
      )
      const destination = workspacePath(
        'newRelativePath' in paths ? paths.newRelativePath : paths.destinationRelativePath
      )
      if (destination === source || destination.startsWith(`${source}/`)) {
        return invalid('Cannot move or copy a path into itself.')
      }
      await sandboxFiles(ctx, worktree, { operation, source, destination })
    } else if (operation === 'delete') {
      const { relativePath, recursive } = parse(FileDelete.strict(), p)
      await sandboxFiles(ctx, worktree, {
        operation,
        source: workspacePath(relativePath),
        recursive: recursive === true
      })
    } else {
      const { relativePath } = parse(FileMutationOpen.strict(), p)
      await sandboxFiles(ctx, worktree, { operation, source: workspacePath(relativePath) })
    }
    return fileChanged(ctx, worktree)
  }
}

export const fileMutations: Record<string, RuntimeCall> = {
  'files.rename': mutate('rename'),
  'files.copy': mutate('copy'),
  'files.createFile': mutate('createFile'),
  'files.createDir': mutate('createDir'),
  'files.delete': mutate('delete')
}

export async function sandboxFiles(
  ctx: RuntimeContext,
  worktree: Workspace,
  request: FileOperation
) {
  if (!folderIdOfSelector(worktree.id)) {
    workspacePath(worktree.cwd, true)
  }
  const blocked = ctx.db
    .prepare('SELECT cwd FROM padorca_repos WHERE scope=?')
    .all(scope(ctx))
    .map((row) => childPath(worktree.cwd, String(row.cwd)))
    .filter(Boolean)
  const input = JSON.stringify({ root: worktree.path, blocked, reserved, ...request })
  const result = await run(
    ctx,
    worktree.cwd,
    ['/usr/bin/python3', '-I', '-S', '-c', program],
    input
  )
  ctx.signal.throwIfAborted()
  switch (result.exitCode) {
    case 0:
      return { output: result.stdout, truncated: false }
    case 10:
      return invalid('Protected path, unsupported link or workspace changed.')
    case 11:
      throw new RuntimeError('ENOENT', 'No such file or directory')
    case 12:
      throw new RuntimeError(
        request.operation === 'rename' ? FILE_WRITE_REFUSED_CODE : 'EEXIST',
        'The destination already exists.'
      )
    case 13:
      throw new RuntimeError(
        'result_too_large',
        'Too many entries or bytes for this file operation.'
      )
    case 14:
      return invalid('Confirm directory deletion explicitly. Refresh if the entry changed.')
    case 15:
      return invalid('Search failed. Check the search pattern and file filters.')
    case 16:
      return { output: result.stdout, truncated: true }
    case null:
    default:
      throw new RuntimeError('command_failed', 'The workspace file operation failed.')
  }
}
