import { keyExpressionAt, networks } from '@saffron/core'
import type { LedgerSession } from '@saffron/ledger'
import { backupFile, compileWallet, shownKeyNames } from '@saffron/miniscript'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { endSession, startSession } from '../src/account/session'
import { openWithLedger } from '../src/setup/open-backup'
import { backupProblem, pickBackup, pickedBackup } from '../src/ui/shell/picked-backup'
import { loadEngine } from './engine'
import { addressSession } from './session-fixture'
import { accountKey, network } from './wallet-fixtures'

const ledgerSeed = new Uint8Array(32).fill(8)
const otherSeed = new Uint8Array(32).fill(9)
const asked: string[] = []
let connectedSeed = ledgerSeed

vi.mock('@saffron/ledger', () => ({
  withLedger: async (
    ledgerNetwork: 'regtest',
    _connection: string,
    action: (session: LedgerSession) => Promise<unknown>,
  ) =>
    action({
      client: {
        getExtendedPubkey: async (path: string) => {
          asked.push(path)

          return keyExpressionAt(connectedSeed, path, networks.regtest).split(']')[1]
        },
      },
      network: ledgerNetwork,
    } as unknown as LedgerSession),
}))

beforeAll(loadEngine)

describe('opening a backup', () => {
  let contents: string

  beforeAll(() => {
    const analysis = compileWallet({
      text: 'and(pk(@0),pk(@1))',
      keys: [accountKey(0), keyExpressionAt(ledgerSeed, "m/48'/1'/12'/2'", networks.regtest)],
      context: 'wsh',
      network,
    })

    contents = backupFile({
      name: 'Vault',
      network,
      analysis,
      keyNames: shownKeyNames(analysis, []),
      createdAtHeight: 120,
    }).contents
  })

  it('drops a file still being read when its account signs out', async () => {
    startSession(addressSession)
    const reading = pickBackup(new File([contents], 'vault.txt'))

    endSession(addressSession)
    await reading

    expect(pickedBackup.value).toBeNull()
    expect(backupProblem.value).toBeNull()
  })

  it('shows no error from an earlier selection after another file is picked', async () => {
    const first = pickBackup(new File(['wrong file'], 'wrong.txt'))
    const second = pickBackup(new File([contents], 'vault.txt'))

    await Promise.all([first, second])

    expect(pickedBackup.value?.name).toBe('vault.txt')
    expect(backupProblem.value).toBeNull()
  })

  it('finds a Ledger key at a path the backup names', async () => {
    connectedSeed = ledgerSeed
    asked.length = 0

    await expect(openWithLedger(contents)).resolves.toMatchObject({ backup: { name: 'Vault' } })
    expect(asked.at(-1)).toBe("m/48'/1'/12'/2'")
  })

  it("refuses a Ledger that holds none of the wallet's keys", async () => {
    connectedSeed = otherSeed

    await expect(openWithLedger(contents)).rejects.toThrow(
      "None of this Ledger's keys opens the backup",
    )
  })
})
