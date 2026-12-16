import {
  AddressBookIcon,
  Button,
  ChevronRightIcon,
  ChoiceRow,
  groupClass,
  Notice,
  Select,
} from '@saffron/ui'
import { useLayoutEffect, useState } from 'preact/hooks'
import { hasCollectionsApi } from '../../../config/collections'
import { type AutoLock, autoLockChoices } from '../../../shared/auto-lock'
import type { Surface } from '../../../shared/surface'
import { Screen } from '../../components/screen'
import { lockNow } from '../../session/lock'
import { addressBook, appState, errorMessage, perform, refreshAppState } from '../../stores/app'
import { checkedServers, refreshConnection } from '../../stores/connection'
import { navigate } from '../../stores/navigation'
import { type Palette, palettes, type Theme, themes } from '../../stores/stored-theme'
import {
  palette,
  paletteLabels,
  setPalette,
  setTheme,
  theme,
  themeLabels,
} from '../../stores/theme'
import { CollectionSettings } from './collection-settings'
import { ConnectedSites } from './connected-sites'
import { ConnectionCard } from './connection-card'
import { EndpointSettings } from './endpoint-settings'
import { InscriptionSettings } from './inscription-settings'
import { PortalSettings } from './portal-settings'
import { ResetSheet } from './reset-sheet'
import { SettingsRow, SettingsSection } from './settings-section'
import { UnlockMethods } from './unlock-methods'

export function SettingsScreen() {
  const [error, setError] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const settings = appState.value?.settings
  const servers = checkedServers()

  useLayoutEffect(() => {
    refreshConnection()
  }, [servers])

  async function apply(change: () => Promise<null>) {
    setError(null)

    try {
      await change()
      await refreshAppState()
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  if (!settings) return null

  const contactCount = addressBook.value.length

  return (
    <Screen title="Settings">
      <div class={`flex flex-col divide-y divide-line px-3 ${groupClass}`}>
        <SettingsRow title="Appearance">
          <ChoiceRow
            label="Appearance"
            size="small"
            choices={themes.map((value) => ({ value, label: themeLabels[value] }))}
            selected={theme.value}
            onSelect={(choice: Theme) => setTheme(choice)}
          />
        </SettingsRow>
        <SettingsRow title="Palette">
          <ChoiceRow
            label="Palette"
            size="small"
            choices={palettes.map((value) => ({ value, label: paletteLabels[value] }))}
            selected={palette.value}
            onSelect={(choice: Palette) => setPalette(choice)}
          />
        </SettingsRow>
        <SettingsRow title="Auto-lock">
          <Select
            label="Auto-lock after"
            options={autoLockChoices.map((choice) => ({
              value: choice,
              label: autoLockLabel(choice),
            }))}
            selected={settings.autoLockMinutes}
            onSelect={(minutes: AutoLock) =>
              apply(() => perform('settings.setAutoLock', { minutes }))
            }
          />
        </SettingsRow>
        <SettingsRow title="Toolbar opens">
          <ChoiceRow
            label="Toolbar opens"
            size="small"
            choices={[
              { value: 'popup', label: 'Popup' },
              { value: 'side-panel', label: 'Side panel' },
            ]}
            selected={settings.toolbarOpens}
            onSelect={(surface: Surface) =>
              apply(() => perform('settings.setToolbarOpens', { surface }))
            }
          />
        </SettingsRow>
      </div>

      {error && <Notice>{error}</Notice>}

      <UnlockMethods />

      <button
        type="button"
        onClick={() => navigate({ name: 'address-book' })}
        class={`flex min-h-11 shrink-0 items-center gap-2.5 px-3.5 text-left text-sm transition-colors hover:bg-surface-raised ${groupClass}`}
      >
        <span class="text-content-muted" aria-hidden="true">
          <AddressBookIcon size={16} />
        </span>
        <span class="font-medium">Address book</span>
        <span class="ml-auto text-content-muted tabular-nums">
          {contactCount === 0
            ? 'None'
            : `${contactCount.toLocaleString('en-US')} ${contactCount === 1 ? 'contact' : 'contacts'}`}
        </span>
        <span class="text-content-muted">
          <ChevronRightIcon />
        </span>
      </button>

      <ConnectedSites key={appState.value?.activeWalletId} />

      <PortalSettings settings={settings} />

      <SettingsSection title="Servers">
        <EndpointSettings key={servers} settings={settings} />
      </SettingsSection>

      <ConnectionCard />

      <InscriptionSettings
        settings={settings}
        onChange={(addresses) =>
          apply(() => perform('settings.setInscriptionAddresses', { addresses }))
        }
      />

      {hasCollectionsApi(settings.network) && (
        <CollectionSettings
          settings={settings}
          onChange={(enabled) => apply(() => perform('settings.setCollections', { enabled }))}
        />
      )}

      <div class="flex gap-2 pt-1">
        <Button variant="secondary" size="small" onClick={lockNow}>
          Lock now
        </Button>
        <Button variant="ghost" size="small" onClick={() => setResetOpen(true)}>
          <span class="text-danger">Reset Saffron</span>
        </Button>
      </div>
      <ResetSheet open={resetOpen} onClose={() => setResetOpen(false)} />
    </Screen>
  )
}

function autoLockLabel(choice: AutoLock): string {
  if (choice === 'never') return 'Never'

  return choice < 60 ? `${choice} min` : `${choice / 60} h`
}
