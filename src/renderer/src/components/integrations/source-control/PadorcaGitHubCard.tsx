// @protected-copy scope=file
import { Github } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitHubStatus } from '../../../../../shared/padorca/github'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useTranslate } from '@/i18n/use-translate'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import { githubChannel } from '@/web/padorca/github'
import { getActivePadorcaAgentId } from '@/web/padorca/session'
import {
  IntegrationCardDetails,
  IntegrationCardShell
} from '../presentation/integration-card-shell'

type Action = 'connect' | 'select' | 'disconnect' | 'status'
type Selection = { repositoryId: number; write: boolean }

async function requestGitHub(
  agentId: string | undefined,
  action: Action,
  selection: Selection | undefined,
  signal: AbortSignal
): Promise<GitHubStatus | { url: string } | 'error'> {
  try {
    if (!agentId || agentId !== getActivePadorcaAgentId()) {
      return 'error'
    }
    const response = await fetch(`/api/github/${action}`, {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, ...selection }),
      signal
    })
    if (!response.ok) {
      return 'error'
    }
    const result: GitHubStatus | { url: string } = await response.json()
    signal.throwIfAborted()
    if ('url' in result) {
      const url = new URL(result.url)
      if (
        action !== 'connect' ||
        url.origin !== 'https://github.com' ||
        url.pathname !== '/login/oauth/authorize'
      ) {
        return 'error'
      }
      if (navigator.userActivation?.isActive) {
        openAppHttpLink(url.href, { destination: 'system', localSource: true })
      }
    }
    return result
  } catch {
    return 'error'
  }
}

export function PadorcaGitHubCard(): React.JSX.Element {
  const t = useTranslate()
  const agentId = getActivePadorcaAgentId()
  const [status, setStatus] = useState<GitHubStatus>()
  const [authorization, setAuthorization] = useState<string>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [repository, setRepository] = useState('')
  const [write, setWrite] = useState(false)
  const current = useRef<AbortController | null>(null)

  const run = useCallback(
    async (action: Action, selection?: Selection) => {
      if (current.current) {
        return
      }
      const controller = new AbortController()
      current.current = controller
      setError(false)
      setBusy(true)
      const result = await requestGitHub(agentId, action, selection, controller.signal)
      if (current.current !== controller) {
        return
      }
      current.current = null
      setBusy(false)
      if (result !== 'error' && 'url' in result) {
        setAuthorization(result.url)
        return
      }
      setAuthorization(undefined)
      if (result === 'error') {
        setError(true)
        setStatus(undefined)
        return
      }
      const selected = result.state === 'authorized' && result.selected
      setRepository(selected ? String(selected.id) : '')
      setWrite(selected ? selected.write : false)
      setStatus(result)
    },
    [agentId]
  )

  useEffect(() => {
    void run('status')
    const channel = new BroadcastChannel(githubChannel)
    channel.onmessage = (event) => {
      if (event.data?.result === '#github-connected') {
        channel.postMessage(event.data.receipt)
        void run('status')
      } else if (event.data?.result === '#github-error') {
        channel.postMessage(event.data.receipt)
        setAuthorization(undefined)
        setError(true)
      }
    }
    return () => {
      channel.close()
      current.current?.abort()
      current.current = null
    }
  }, [run])

  const account = status?.state === 'authorized' ? status : undefined
  const choice = account?.repositories.find((item) => String(item.id) === repository)
  const selected = account?.selected
  const canConnect = status?.state === 'disconnected' || status?.state === 'reconnect'
  const label =
    status?.state === 'unconfigured'
      ? t('padorca.github.disabled', 'Not configured')
      : status?.state === 'unsupported'
        ? t('padorca.github.unsupported', 'Requires E2B')
        : status?.state === 'reconnect'
          ? t('padorca.github.expired', 'Sign in again')
          : selected
            ? t('padorca.github.connected', 'Connected')
            : account
              ? t('padorca.github.choose', 'Choose a repository')
              : error
                ? t('padorca.github.unknown', 'Unavailable')
                : t('padorca.github.off', 'Not connected')

  return (
    <IntegrationCardShell
      icon={<Github className="size-5" />}
      name="GitHub"
      checking={busy}
      statusLabel={label}
      statusTone={selected ? 'connected' : 'neutral'}
      description={
        status?.state === 'unconfigured'
          ? t(
              'padorca.github.unconfigured',
              'The Padorca GitHub App is not configured on this server.'
            )
          : t(
              'padorca.github.scope',
              'Clone and push over HTTPS for one personal repository on this E2B host. Organization installations are not supported.'
            )
      }
      actions={
        <>
          {canConnect && authorization ? (
            <Button asChild size="sm" variant="outline">
              <a href={authorization} target="_blank" rel="noreferrer noopener">
                {t('padorca.github.continue', 'Continue on GitHub')}
              </a>
            </Button>
          ) : (
            canConnect && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void run('connect')}
              >
                {t('padorca.github.signIn', 'Sign in with GitHub')}
              </Button>
            )
          )}
          {(account || error) && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run('disconnect')}
            >
              {t('padorca.github.disconnect', 'Disconnect')}
            </Button>
          )}
          {(status?.state !== 'unconfigured' || error) && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run('status')}>
              {t('padorca.github.refresh', 'Re-check')}
            </Button>
          )}
        </>
      }
    >
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {t(
            'padorca.github.error',
            'Could not confirm GitHub access. Allow pop-ups and retry, or disconnect to remove access.'
          )}
        </p>
      )}
      {account && (
        <IntegrationCardDetails>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="break-all">@{account.login}</span>
            <Button asChild size="sm" variant="link">
              <a href={account.installUrl} rel="noreferrer noopener" target="_blank">
                {t('padorca.github.install', 'Install or configure on GitHub')}
              </a>
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              'padorca.github.trust',
              'Anyone running code on this host can use this access. Trust all project members and disconnect before changing providers. Disconnecting removes access here, not the app installation or existing clones.'
            )}
          </p>
          {selected && (
            <p className="break-all text-sm">
              {selected.name} ·{' '}
              {selected.write
                ? t('padorca.github.rw', 'Read and write')
                : t('padorca.github.ro', 'Read only')}
            </p>
          )}
          {!account.repositories.length ? (
            <p className="text-xs text-muted-foreground">
              {t(
                'padorca.github.empty',
                'Install the app on your personal account, select repositories, then re-check.'
              )}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Select
                value={repository}
                disabled={busy}
                onValueChange={(id) => {
                  setRepository(id)
                  setWrite(false)
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="max-w-full"
                  aria-label={t('padorca.github.repo', 'Repository')}
                >
                  <SelectValue placeholder={t('padorca.github.choose', 'Choose a repository')} />
                </SelectTrigger>
                <SelectContent>
                  {account.repositories.map((repo) => (
                    <SelectItem key={repo.id} value={String(repo.id)}>
                      {repo.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {choice?.write && (
                <Label>
                  <Checkbox
                    disabled={busy}
                    checked={write}
                    onCheckedChange={(next) => setWrite(next === true)}
                  />
                  {t('padorca.github.push', 'Allow push')}
                </Label>
              )}
              <Button
                size="sm"
                disabled={
                  busy || !choice || (choice.id === selected?.id && write === selected.write)
                }
                onClick={() => choice && void run('select', { repositoryId: choice.id, write })}
              >
                {t('padorca.github.apply', 'Apply access')}
              </Button>
            </div>
          )}
        </IntegrationCardDetails>
      )}
    </IntegrationCardShell>
  )
}
