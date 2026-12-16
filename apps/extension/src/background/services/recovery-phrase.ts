import type { IdentityProof, RecoveryPhrase } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import { requireMnemonicSecret } from './seed-access'
import { withConfirmedIdentity } from './session'

export function recoveryPhrase(walletId: string, proof: IdentityProof): Promise<RecoveryPhrase> {
  return withConfirmedIdentity(proof, async () => {
    const record = (await loadWalletState()).wallets.find((wallet) => wallet.id === walletId)

    if (record?.kind !== 'mnemonic') throw new Error('Only a seed wallet has a recovery phrase')

    const secret = await requireMnemonicSecret(walletId)

    return { mnemonic: secret.mnemonic, hasPassphrase: secret.passphrase !== '' }
  })
}
