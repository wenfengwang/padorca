import type { PreloadApi } from '../../../../preload/api-types'
import type { FolderWorkspacePathStatus } from '../../../../shared/folder-workspaces/folder-workspace-path-status'
import type { FolderWorkspace } from '../../../../shared/folder-workspaces/folder-workspace-types'
import type { ProjectGroup } from '../../../../shared/project/groups/project-group-types'
import type { Project } from '../../../../shared/project/project-types'
import { callRuntimeResult, callRuntimeResultWithOwner } from '../runtime/client/web-runtime-calls'

export type PadorcaWorkspaceReads = {
  folderWorkspaces: Pick<PreloadApi['folderWorkspaces'], 'list' | 'get' | 'getPathStatus'>
  projectGroups: Pick<PreloadApi['projectGroups'], 'list'>
  projects: Pick<PreloadApi['projects'], 'list'>
}

export function createPadorcaWorkspaceReads(): PadorcaWorkspaceReads {
  return {
    folderWorkspaces: {
      list: async () => {
        const {
          result: { folderWorkspaces },
          hostId
        } = await callRuntimeResultWithOwner<{
          folderWorkspaces: FolderWorkspace[]
        }>('folderWorkspace.list')
        return folderWorkspaces.map((row) => ({ ...row, executionHostId: hostId }))
      },
      get: async (args) => {
        const { result, hostId } = await callRuntimeResultWithOwner<{
          folderWorkspace: FolderWorkspace | null
        }>('folderWorkspace.show', args)
        const row = result.folderWorkspace
        return row && { ...row, executionHostId: hostId }
      },
      getPathStatus: async (args) => {
        const { status } = await callRuntimeResult<{ status: FolderWorkspacePathStatus }>(
          'folderWorkspace.getPathStatus',
          args
        )
        return status
      }
    },
    projectGroups: {
      list: async () => {
        const { result, hostId } = await callRuntimeResultWithOwner<{ groups: ProjectGroup[] }>(
          'projectGroup.list'
        )
        return result.groups.map((group) => ({ ...group, executionHostId: hostId }))
      }
    },
    projects: {
      list: async () => (await callRuntimeResult<{ projects: Project[] }>('project.list')).projects
    }
  }
}
