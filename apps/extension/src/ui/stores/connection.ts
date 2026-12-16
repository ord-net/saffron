import { signal } from '@preact/signals'
import { endpointsFor } from '../../config/network'
import { sendOperation } from '../../messaging/client'
import type { ChainHealthResult } from '../../messaging/operations'
import { appState, errorMessage } from './app'

export type ConnectionState =
  | { status: 'checking'; previous: ChainHealthResult | null }
  | { status: 'ready'; health: ChainHealthResult; servers: string | null }
  | { status: 'failed'; message: string }

export const connection = signal<ConnectionState>({ status: 'checking', previous: null })

// While it checks again, the card keeps the last answer only for the same network and servers.
export async function refreshConnection(): Promise<void> {
  const current = connection.value
  const servers = checkedServers()
  const checking: ConnectionState = {
    status: 'checking',
    previous: current.status === 'ready' && current.servers === servers ? current.health : null,
  }

  connection.value = checking

  let result: ConnectionState

  try {
    result = {
      status: 'ready',
      health: await sendOperation('chain.health', null),
      servers,
    }
  } catch (error) {
    result = { status: 'failed', message: errorMessage(error) }
  }

  if (connection.value === checking && servers === checkedServers()) connection.value = result
}

export function checkedServers(): string | null {
  const settings = appState.value?.settings

  if (!settings) return null

  const { esploraUrl, ordUrl } = endpointsFor(settings, settings.network)

  return `${settings.network} ${esploraUrl} ${ordUrl}`
}
