export type GitHubRepository = { id: number; name: string; write: boolean }

export type GitHubStatus =
  | { state: 'unconfigured' | 'unsupported' | 'disconnected' | 'reconnect' }
  | {
      state: 'authorized'
      login: string
      installUrl: string
      repositories: GitHubRepository[]
      selected: GitHubRepository | null
    }
