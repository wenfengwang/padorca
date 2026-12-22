import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'

export const githubChannel = 'padorca:github:return'

export function finishGitHubRedirect(): boolean {
  if (location.search || !['#github-connected', '#github-error'].includes(location.hash)) {
    return false
  }
  const result = location.hash
  history.replaceState(history.state, '', location.pathname)
  const channel = new BroadcastChannel(githubChannel)
  const receipt = createNonSecureContextUuid()
  channel.onmessage = (event) => {
    if (event.data === receipt) {
      channel.close()
      window.close()
    }
  }
  channel.postMessage({ result, receipt })
  window.setTimeout(() => channel.close(), 5000)
  return true
}
