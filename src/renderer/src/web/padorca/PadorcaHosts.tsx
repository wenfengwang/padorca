import { useCallback, useEffect, useRef, useState } from 'react'
import { Pencil, Plus, RefreshCw, Trash2, Unplug } from 'lucide-react'
import {
  ServerListRow,
  ServerRowChip,
  type ServerRowStatus
} from '@/components/settings/host-rows/ServerListRow'
import {
  SettingsGroup,
  SETTINGS_GROUP_BLEED_CLASS
} from '@/components/settings/section-layout/SettingsGroup'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { HostDialog } from './HostDialog'
import { loadHosts, runHostAction, type HostAction } from './host-actions'
import { getActivePadorcaAgentId, getPadorcaAccount } from './session'

async function requestHosts(operation: HostAction | undefined, name: string, signal: AbortSignal) {
  try {
    return operation ? await runHostAction(operation, name, signal) : await loadHosts(signal)
  } catch {
    return null
  }
}

export function PadorcaHosts({
  addServerIntentSignal
}: {
  addServerIntentSignal?: number
}): React.JSX.Element {
  const t = useTranslate()
  const [account, setAccount] = useState(getPadorcaAccount)
  const [action, setAction] = useState<HostAction | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const current = getActivePadorcaAgentId()
  const error = failed
    ? t(
        'web.padorca.hosts.failed',
        'Could not complete the request. Refresh the server list and try again.'
      )
    : null
  const status: Record<string, ServerRowStatus> = {
    awake: { label: t('web.padorca.hosts.awake', 'Awake'), tone: 'success' },
    sleeping: { label: t('web.padorca.hosts.sleeping', 'Sleeping'), tone: 'muted' },
    lost: { label: t('web.padorca.hosts.lost', 'Sandbox lost'), tone: 'destructive' }
  }
  const run = useCallback(async (operation?: HostAction, name = '') => {
    if (pending.current) {
      return
    }
    const controller = new AbortController()
    pending.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
    setBusy(true)
    setFailed(false)
    const result = await requestHosts(operation, name, signal)
    if (pending.current !== controller) {
      return
    }
    pending.current = null
    setBusy(false)
    if (result === null || signal.aborted) {
      setFailed(true)
    } else if (result) {
      setAccount(result)
      if (operation) {
        setAction(null)
      }
    }
  }, [])
  const edit = (next: HostAction | null) => {
    setFailed(false)
    setAction(next)
  }
  useEffect(() => {
    if (addServerIntentSignal) {
      setAction({ kind: 'create', requestId: createNonSecureContextUuid() })
    }
  }, [addServerIntentSignal])
  useEffect(() => {
    void run()
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [run])

  return (
    <div data-settings-section="default-runtime" className="space-y-2 text-left">
      <SettingsGroup
        title={t('auto.components.settings.serverList.serversCaption', 'Servers')}
        action={
          <div className="flex gap-2">
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => void run()}>
              {t('web.padorca.hosts.refresh', 'Refresh')}
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => edit({ kind: 'create', requestId: createNonSecureContextUuid() })}
            >
              <Plus />
              {t('auto.components.settings.serverList.addServer', 'Add server')}
            </Button>
          </div>
        }
      >
        {account.agents.length === 0 && (
          <p className="py-3 text-xs text-muted-foreground">
            {t('auto.components.settings.serverList.noServers', 'No servers')}
          </p>
        )}
        {account.agents.map((host) => {
          const active = current === host.id
          const lost = host.state === 'lost'
          return (
            <div
              key={host.id}
              data-settings-row=""
              data-current={active}
              className={`${SETTINGS_GROUP_BLEED_CLASS} data-[current=true]:bg-accent`}
            >
              <ServerListRow
                name={host.name}
                meta={<span className="truncate font-mono">{host.id}</span>}
                status={status[host.state]}
                chips={
                  active ? (
                    <ServerRowChip>{t('web.padorca.hosts.current', 'Current')}</ServerRowChip>
                  ) : null
                }
                menuDisabled={busy}
                primaryAction={
                  !active && !lost ? (
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      onClick={() => {
                        if (current) {
                          edit({ kind: 'switch', host })
                        } else {
                          void run({ kind: 'switch', host })
                        }
                      }}
                    >
                      {current
                        ? t('web.padorca.hosts.switch', 'Switch')
                        : t('web.padorca.hosts.connect', 'Connect')}
                    </Button>
                  ) : null
                }
                menuItems={
                  <>
                    <DropdownMenuItem onSelect={() => edit({ kind: 'rename', host })}>
                      <Pencil />
                      {t('web.padorca.hosts.rename', 'Rename')}
                    </DropdownMenuItem>
                    {active && (
                      <DropdownMenuItem onSelect={() => edit({ kind: 'remove', host })}>
                        <Unplug />
                        {t('web.padorca.hosts.remove', 'Remove connection')}
                      </DropdownMenuItem>
                    )}
                    {lost && (
                      <DropdownMenuItem onSelect={() => edit({ kind: 'rebuild', host })}>
                        <RefreshCw />
                        {t('web.padorca.hosts.rebuild', 'Rebuild sandbox')}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => edit({ kind: 'delete', host })}
                    >
                      <Trash2 />
                      {t('web.padorca.hosts.delete', 'Delete server')}
                    </DropdownMenuItem>
                  </>
                }
              />
            </div>
          )
        })}
      </SettingsGroup>
      {action ? (
        <HostDialog
          action={action}
          busy={busy}
          error={error}
          onClose={() => edit(null)}
          onSubmit={(name) => void run(action, name)}
        />
      ) : error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
