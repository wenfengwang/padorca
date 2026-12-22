// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from 'vitest'
import { createWebSettingsApi } from './web-settings-api'
import { getStoredSettings } from './web-preferences-store'

vi.mock('../../padorca/mode', () => ({ isPadorca: true }))
vi.mock('../../padorca/session', () => ({
  isPadorca: true,
  hasRuntimeAccess: () => false,
  privateStorageName: (name: string) => `private:${name}`
}))

afterEach(() => localStorage.clear())

it('never inherits Orca bypass defaults but retains deliberate Padorca choices across reloads', async () => {
  expect(getStoredSettings().agentPermissionDefault).toBe('own')
  localStorage.setItem(
    'private:orca.web.settings.v1',
    JSON.stringify({
      agentPermissionDefault: 'full-access',
      agentPermissionOverrides: { claude: 'full-access', codex: 'ask' }
    })
  )
  const { settings } = createWebSettingsApi()
  await settings.set!({ theme: 'dark' })
  expect(getStoredSettings()).toMatchObject({
    agentPermissionDefault: 'own',
    agentPermissionOverrides: { claude: 'own', codex: 'ask' }
  })
  await settings.set!({
    agentPermissionDefault: 'full-access',
    agentPermissionOverrides: { codex: 'auto' }
  })
  await settings.set!({ theme: 'light' })
  const saved = getStoredSettings()
  expect(saved.agentPermissionDefault).toBe('full-access')
  expect(saved.agentPermissionOverrides).toEqual({ codex: 'auto' })
  await settings.set!({ agentPermissionDefault: 'own' })
  expect(getStoredSettings()).toMatchObject({
    agentPermissionDefault: 'own',
    agentPermissionOverrides: { codex: 'auto' }
  })
})
