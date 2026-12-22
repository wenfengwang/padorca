export type PadorcaHost = {
  id: string
  name: string
  state: 'awake' | 'sleeping' | 'lost'
}

export type PadorcaAccount = {
  userId: string
  projectId: string
  agents: PadorcaHost[]
  initial: boolean
}

export type PadorcaSandboxProvider = {
  id: string
  name: string
  kind: string
  scope: 'project' | 'deployment'
  default: boolean
  inUse: boolean
}
