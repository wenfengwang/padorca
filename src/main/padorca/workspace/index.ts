import type { DatabaseSync } from 'node:sqlite'
import type { RuntimeCapability } from '../../../shared/remote-runtime/protocol/protocol-version'
import {
  FOLDER_WORKSPACE_PATH_STATUS_RUNTIME_CAPABILITY,
  WORKTREE_OPEN_EXISTING_BRANCH_RUNTIME_CAPABILITY,
  WORKTREE_OPEN_EXISTING_BRANCH_V2_RUNTIME_CAPABILITY,
  WORKTREE_OPEN_EXISTING_BRANCH_V2_REQUEST_RUNTIME_CAPABILITY
} from '../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'
import type { RuntimeCall, RuntimeStream } from '../context'
import { initCatalog } from './catalog'
import { folderWorkspaceCalls, initFolderWorkspaces } from './folder-workspaces'
import { initRootUsage } from './root-usage'
import { initHistoryFolders } from './session-folders'
import { repositoryCalls } from './repositories'
import { initTerminals } from './terminals'
import { terminalCalls } from './terminal-rpc'
import { multiplex } from './multiplex'
import { fileCalls } from './files'
import { watchFiles } from './file-watch'
import { gitCalls, gitStreams } from './git'
import { FILE_MUTATION_OWNERSHIP_RUNTIME_CAPABILITY } from '../../../shared/file-access/files-runtime-capabilities'
import { FILE_WRITE_DISK_PRECONDITION_RUNTIME_CAPABILITY } from '../../../shared/file-write/file-write-disk-precondition'

export { botHomeAccess, registerBotHome } from './folder-workspaces'
export {
  listWorkspaces,
  lookupWorkspace,
  resolveSessionWorkspace,
  resolveWorkspace
} from './session-folders'
export { listTerminalTabs, listAllTerminalTabs, closeTerminalTab } from './terminals'

export function initWorkspace(db: DatabaseSync): void {
  initCatalog(db)
  initFolderWorkspaces(db)
  initRootUsage(db)
  initHistoryFolders(db)
  initTerminals(db)
}

export const workspaceCapabilities: RuntimeCapability[] = [
  'terminal.multiplex.v1',
  WORKTREE_OPEN_EXISTING_BRANCH_RUNTIME_CAPABILITY,
  WORKTREE_OPEN_EXISTING_BRANCH_V2_RUNTIME_CAPABILITY,
  WORKTREE_OPEN_EXISTING_BRANCH_V2_REQUEST_RUNTIME_CAPABILITY,
  FOLDER_WORKSPACE_PATH_STATUS_RUNTIME_CAPABILITY,
  FILE_MUTATION_OWNERSHIP_RUNTIME_CAPABILITY,
  FILE_WRITE_DISK_PRECONDITION_RUNTIME_CAPABILITY
]
export const workspaceCalls: Record<string, RuntimeCall> = {
  ...repositoryCalls,
  ...folderWorkspaceCalls,
  ...terminalCalls,
  ...fileCalls,
  ...gitCalls
}
export const workspaceStreams: Record<string, RuntimeStream> = {
  ...gitStreams,
  'terminal.multiplex': multiplex,
  'files.watch': watchFiles
}
