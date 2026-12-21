export type PadorcaAccount = {
  userId: string
  projectId: string
  agents: { id: string; name: string }[]
}

export type PadorcaSandboxProvider = {
  id: string
  name: string
  kind: string
  scope: 'project' | 'deployment'
  default: boolean
  inUse: boolean
}
