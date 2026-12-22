import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { closeActiveRuntimeClients, webRuntimeState } from '../runtime/client/web-runtime-session'
import {
  beginLogin,
  openConnection,
  takeConnectionIntent,
  type ConnectionIntent,
  type ConnectionResult
} from './initial-connection'
import { authenticate, isAllowedRuntimeEnvironment } from './session'

export function PadorcaConnect({ children }: { children: React.JSX.Element }): React.JSX.Element {
  const t = useTranslate()
  const intent = useRef<ConnectionIntent | null>(null)
  const [result, setResult] = useState<ConnectionResult | 'pending' | 'check-failed'>('pending')

  useEffect(() => {
    if (result !== 'pending') {
      return
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
    // StrictMode may restart this effect after the redirect marker and URL have been consumed.
    if (intent.current === null) {
      intent.current = takeConnectionIntent()
    }
    void openConnection(intent.current, signal).then(
      (outcome) => {
        if (!controller.signal.aborted) {
          if (outcome === 'ready') {
            intent.current = 'restore'
          }
          setResult(outcome)
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setResult('check-failed')
        }
      }
    )
    return () => controller.abort()
  }, [result])

  useEffect(() => {
    if (result !== 'ready') {
      return
    }
    let pending: AbortController | undefined
    const check = () => {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      void authenticate(signal).then(
        (account) => {
          if (signal.aborted) {
            return
          }
          const environment = webRuntimeState.activeEnvironment
          if (!account || !environment || !isAllowedRuntimeEnvironment(environment)) {
            closeActiveRuntimeClients()
            setResult(account ? 'unavailable' : 'signed-out')
          }
        },
        () => {}
      )
    }
    const visible = () => {
      if (!document.hidden) {
        check()
      }
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        check()
      }
    }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('pageshow', restore)
    return () => {
      pending?.abort()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pageshow', restore)
    }
  }, [result])

  if (result === 'ready') {
    return children
  }
  const connect = () => {
    if (result !== 'check-failed') {
      intent.current = 'connect'
    }
    setResult('pending')
  }
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background px-4 text-center text-sm text-foreground">
      {result === 'pending' ? (
        <p role="status" className="text-muted-foreground">
          {t('web.padorca.connecting', 'Connecting to Paddock…')}
        </p>
      ) : result === 'signed-out' ? (
        <Button asChild>
          <a
            href="/auth/login"
            referrerPolicy="no-referrer"
            onClick={() => beginLogin(typeof intent.current === 'object')}
          >
            {t('web.padorca.signIn', 'Login with Paddock')}
          </a>
        </Button>
      ) : result === 'disconnected' ? (
        <Button onClick={connect}>{t('web.padorca.reconnect', 'Reconnect')}</Button>
      ) : result === 'invalid-link' || result === 'keep-saved' ? (
        <>
          <p role="alert">
            {t(
              'web.padorca.linkError',
              'This link can’t be used with your current connection. Open a valid link after signing in.'
            )}
          </p>
          <Button onClick={connect}>
            {result === 'keep-saved'
              ? t('auto.web.WebConnect.keepSavedServer', 'Keep saved server')
              : t('web.padorca.connectOwn', 'Connect to my host')}
          </Button>
        </>
      ) : (
        <>
          <p role="alert">
            {result === 'unavailable'
              ? t(
                  'web.padorca.unavailable',
                  'Your saved host is unavailable. Check your project access.'
                )
              : t('web.padorca.failed', 'Could not connect to Paddock.')}
          </p>
          <Button onClick={result === 'unavailable' ? () => location.reload() : connect}>
            {t('common.retry', 'Retry')}
          </Button>
        </>
      )}
    </main>
  )
}
