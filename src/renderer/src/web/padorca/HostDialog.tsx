import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { useRequiredField } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { useTranslate } from '@/i18n/use-translate'
import type { HostAction } from './host-actions'

export function HostDialog({
  action,
  busy,
  error,
  onClose,
  onSubmit
}: {
  action: HostAction
  busy: boolean
  error: string | null
  onClose: () => void
  onSubmit: (name: string) => void
}): React.JSX.Element {
  const t = useTranslate()
  const id = useId()
  const [name, setName] = useState(action.kind === 'rename' ? action.host.name : '')
  const field = useRequiredField(name)
  const editing = action.kind === 'create' || action.kind === 'rename'
  const destructive = action.kind === 'delete' || action.kind === 'rebuild'
  const title = {
    create: t('web.padorca.hosts.create', 'Create server'),
    rename: t('web.padorca.hosts.rename', 'Rename'),
    delete: t('web.padorca.hosts.delete', 'Delete server'),
    remove: t('web.padorca.hosts.remove', 'Remove connection'),
    rebuild: t('web.padorca.hosts.rebuild', 'Rebuild sandbox'),
    switch: t('web.padorca.hosts.switch', 'Switch')
  }[action.kind]
  const description = {
    create: t(
      'web.padorca.hosts.createHint',
      'Create a server in this project using its default sandbox provider.'
    ),
    rename: t('web.padorca.hosts.renameHint', 'Choose a new name for this server.'),
    delete: t(
      'web.padorca.hosts.deleteHint',
      'Permanently delete this server, its files and sessions. Running tasks will stop. This cannot be undone.'
    ),
    remove: t(
      'web.padorca.hosts.removeHint',
      'Disconnect this browser. The server and its files will not be deleted.'
    ),
    rebuild: t(
      'web.padorca.hosts.rebuildHint',
      'Replace the lost sandbox with an empty one. This will not restore files or running tasks.'
    ),
    switch: t(
      'web.padorca.hosts.switchHint',
      'Open this server in your browser. Save your edits first. Switching does not stop tasks on the previous server.'
    )
  }[action.kind]
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose()
        }
      }}
    >
      <DialogContent surface="security" className="sm:max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {action.kind !== 'create' && (
          <div className="space-y-1 rounded-md border border-border bg-muted px-3 py-2 text-xs break-all">
            <div className="font-medium">{action.host.name}</div>
            <div className="font-mono text-muted-foreground">{action.host.id}</div>
          </div>
        )}
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && (!editing || field.validate())) {
              onSubmit(name.trim())
            }
          }}
        >
          {editing && (
            <div className="space-y-2">
              <Label htmlFor={id}>{t('web.padorca.hosts.name', 'Server name')}</Label>
              <Input
                id={id}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                disabled={busy}
                {...field.props}
              />
              {field.hint}
            </div>
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant={destructive ? 'destructive' : 'default'} disabled={busy}>
              {busy && <LoadingSpinner className="size-4" />}
              {action.kind === 'delete'
                ? t('web.padorca.hosts.confirmDelete', 'Delete permanently')
                : title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
