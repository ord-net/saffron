import { useEffect, useState } from 'preact/hooks'
import { rememberWallet, updateListedBackup } from '../../account/wallet-list'
import type { BuiltWallet } from '../../setup/wallet-setup'
import { errorMessage } from '../error-message'

// The account's list keeps the wallet, and its copy's names the same as the ones its events build.
// The page hands over only a wallet it shows, which is never another than the copy's.
export function useListedWallet(
  secret: string,
  name: string,
  wallet: BuiltWallet | null,
): string | null {
  const [error, setError] = useState<string | null>(null)
  const backup = wallet?.record ?? null

  useEffect(() => {
    rememberWallet(secret, name).catch((caught: unknown) => setError(errorMessage(caught)))
  }, [secret, name])

  useEffect(() => {
    if (!backup) return

    updateListedBackup(secret, backup).catch((caught: unknown) => setError(errorMessage(caught)))
  }, [secret, backup])

  return error
}
