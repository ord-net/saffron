import { readFileSync } from 'node:fs'
import {
  accountId,
  expiredSignInMessage,
  extendedKeyPublicKey,
  keyExpressionAt,
  masterFingerprint,
  memberStatement,
  mnemonicToSeed,
  networks,
  newSignInChallenge,
  portalKeys,
  signInText,
  verifyLegacyMessage,
  verifySignIn,
} from '@saffron/core'
import { loadMiniscript, receiveAndChangeEnding, templateKeyEnding } from '@saffron/miniscript'
import { providerErrorCodes } from '@saffron/provider'
import { hex } from '@scure/base'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { untrustedPortalMessage } from '../src/background/provider/portal-params'
import { saveContact } from '../src/background/services/address-book'
import { miniscriptDetails } from '../src/background/services/miniscript-details'
import {
  addMiniscriptWallet,
  keepInviteLink,
  miniscriptKey,
} from '../src/background/services/miniscript-wallets'
import {
  draftForAnotherWalletMessage,
  expiredHandoffMessage,
  openInPortal,
} from '../src/background/services/portal-handoffs'
import {
  keyNotHeldMessage,
  signInSeeds,
  signInToPortal,
  walletElsewhereMessage,
} from '../src/background/services/portal-signing'
import { LockedError, lock, unlock } from '../src/background/services/session'
import { loadSettings, setCollections } from '../src/background/services/settings'
import { askSiteAgain } from '../src/background/services/site-window'
import { StaleReviewError } from '../src/background/services/stale-review'
import {
  defaultPortal,
  forgetPortal,
  trustedPortals,
  trustPortal,
} from '../src/background/services/trusted-portals'
import { addMnemonicWallet, requireActiveWallet } from '../src/background/services/wallets'
import {
  loadWalletState,
  updateAccountState,
  updateWalletState,
} from '../src/background/state/state-store'
import { writeStorage } from '../src/background/storage/extension-storage'
import { hostedPortalUrl, localPortalUrl as portalUrl } from '../src/config/portal'
import { ambiguousContactMessage } from '../src/shared/address-book'
import { portalChangedMessage } from '../src/shared/portal-sharing'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import { externalAddress, externalLookalike } from './fake-chain'
import {
  call,
  failureOf,
  openWindows,
  origin,
  rejectedInSaffron,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import { mnemonic, startWallet, vaultPassword } from './service-setup'

// The statement a portal at this origin writes for a member.
function statementAt(portal: string): string {
  return memberStatement({
    portal,
    walletId: 'AAAAAAAAAAAAAAAAAAAAAA',
    author: 'BBBBBBBBBBBBBBBBBBBBBB',
    slot: 1,
  })
}

const statement = statementAt(portalUrl)
const otherMnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

// A key as other wallets write it, which the portal respells before it asks Saffron for a proof,
// and two paths that only begin as a BIP87 account's does.
const refusedSpellings: [string, (key: string) => string][] = [
  ['an uppercase fingerprint', (key) => `[${key.slice(1, 9).toUpperCase()}${key.slice(9)}`],
  ['h for hardened steps', (key) => key.replace("/87'/1'/0'", '/87h/1h/0h')],
  ['its receive and change ending', (key) => `${key}${receiveAndChangeEnding}`],
  ["a template's ending", (key) => `${key}${templateKeyEnding}`],
  ['spaces around it', (key) => ` ${key} `],
  ['unhardened steps', (key) => key.replace("/87'/1'/0'", '/87/1/0')],
  ['a step past the account', (key) => key.replace("/87'/1'/0'", "/87'/1'/0'/0")],
]

let walletId: string

beforeAll(() => {
  loadMiniscript(
    readFileSync(
      new URL('../../../packages/miniscript/wasm/saffron_miniscript_bg.wasm', import.meta.url),
    ),
  )
})

beforeEach(async () => {
  await startWallet()
  walletId = (await requireActiveWallet()).id
  watchApprovalWindows()
})

afterEach(stopWatching)

async function miniscriptWalletText(blocks: number): Promise<string> {
  const own = (await miniscriptKey(walletId)).key
  const cosigner = keyExpressionAt(
    await mnemonicToSeed(otherMnemonic, ''),
    "m/87'/1'/0'",
    networks.regtest,
  )

  return `tr(${own}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),older(${blocks})))`
}

// What a portal's page names when it asks for a draft: the wallet it built from the link's events.
async function builtWallet(id: string): Promise<{ network: string; descriptor: string }> {
  const record = (await loadWalletState()).wallets.find((wallet) => wallet.id === id)

  if (record?.kind !== 'miniscript') throw new Error('no such miniscript wallet')

  return { network: record.network, descriptor: record.descriptor }
}

function challenge(at = Date.now(), portal = portalUrl): string {
  return signInText(newSignInChallenge(portal, at))
}

describe('signInToPortal', () => {
  it("signs in with the seed's own key for the portal, and hands over its list key", async () => {
    const text = signInText(newSignInChallenge(portalUrl, Date.now(), true))
    const answer = call('signInToPortal', { challenge: text }, portalUrl)
    const requestId = await waitingRequest()

    const seed = await mnemonicToSeed(mnemonic, '')
    const expectedFingerprint = masterFingerprint(seed)

    expect(await approvalView(requestId)).toEqual({
      kind: 'portal-sign-in',
      origin: portalUrl,
      signOutOthers: true,
      trusted: true,
      seeds: [
        { walletId, name: 'Wallet 1', fingerprint: expectedFingerprint, miniscriptWallets: [] },
      ],
      problem: null,
    })

    await approve(requestId, { walletId })

    const signedIn = (await answer) as {
      account: string
      signature: string
      listKey: string
      fingerprint: string
      wallets: unknown[]
    }
    const keys = portalKeys(seed, portalUrl)
    const account = { kind: 'saffron', publicKey: hex.encode(keys.publicKey) } as const

    expect(signedIn.account).toBe(accountId(account))
    expect(verifySignIn(account, text, signedIn.signature)).toBe(true)
    expect(signedIn.listKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(signedIn.fingerprint).toBe(expectedFingerprint)
    expect(signedIn.wallets).toEqual([])
    expect(await openWindows()).toBe(0)
  })

  it("offers the active wallet's seed first", async () => {
    await addMnemonicWallet({ name: 'Second', mnemonic: otherMnemonic, passphrase: '' })

    const second = (await requireActiveWallet()).id
    const answer = call('signInToPortal', { challenge: challenge() }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      seeds: [
        { walletId: second, name: 'Second' },
        { walletId, name: 'Wallet 1' },
      ],
    })

    await approve(requestId, { walletId: second })
    await answer
  })

  it('answers only a site that can be a portal, and only a fresh sign-in text for it', async () => {
    const plain = 'http://portal.example'

    expect(
      await failureOf(call('signInToPortal', { challenge: challenge(Date.now(), plain) }, plain)),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: "Saffron can't use this site as a portal",
    })

    const otherPortal = signInText(newSignInChallenge('https://portal.example', Date.now()))

    expect(
      (await failureOf(call('signInToPortal', { challenge: otherPortal }, portalUrl))).message,
    ).toContain('https://portal.example')
    expect(
      (
        await failureOf(
          call('signInToPortal', { challenge: challenge(Date.now() - 301_000) }, portalUrl),
        )
      ).message,
    ).toBe(expiredSignInMessage)
    expect(
      (await failureOf(call('signInToPortal', { challenge: 'Sign in' }, portalUrl))).code,
    ).toBe(providerErrorCodes.invalidParams)
    expect(await openWindows()).toBe(0)
  })

  it('trusts a new portal once the user signs in there, and answers it from then on', async () => {
    const key = (await miniscriptKey(walletId)).key
    const proof = { network: 'regtest', key, statement: statementAt(origin) }

    expect(await failureOf(call('proveMiniscriptKey', proof, origin))).toEqual({
      code: providerErrorCodes.invalidParams,
      message: untrustedPortalMessage,
    })

    const refused = failureOf(
      call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin),
    )

    expect(await approvalView(await waitingRequest())).toMatchObject({ origin, trusted: false })
    await rejectApproval(await waitingRequest())
    await refused
    expect((await loadSettings()).trustedPortals).toEqual([])

    const answer = call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin)
    const signInId = await waitingRequest(2)

    await approvalView(signInId)
    await approve(signInId, { walletId })
    await answer

    expect((await loadSettings()).trustedPortals).toEqual([origin])

    const proving = failureOf(call('proveMiniscriptKey', proof, origin))

    expect(await approvalView(await waitingRequest(3))).toMatchObject({ kind: 'miniscript-proof' })
    await rejectApproval(await waitingRequest(3))
    await proving
  })

  it('drops a local portal a development build trusted from a release build', async () => {
    const local = 'http://127.0.0.1:8788'

    await writeStorage('local', localKeys.settings, {
      ...(await loadSettings()),
      trustedPortals: [local, origin],
      defaultPortal: local,
    })
    expect((await loadSettings()).trustedPortals).toEqual([local, origin])

    vi.stubEnv('MODE', 'production')

    try {
      expect(await loadSettings()).toMatchObject({ trustedPortals: [origin], defaultPortal: null })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps a portal off the list when another setting changes as it is removed', async () => {
    await trustPortal(origin)
    await Promise.all([forgetPortal(origin), setCollections(false)])

    expect(await trustedPortals()).not.toContain(origin)
    expect((await loadSettings()).collections).toBe(false)
  })

  it('lists the hosted portal once in a release build after an earlier build trusted it', async () => {
    await writeStorage('local', localKeys.settings, {
      ...(await loadSettings()),
      trustedPortals: [hostedPortalUrl, origin],
      defaultPortal: hostedPortalUrl,
    })
    expect(await trustedPortals()).toEqual([portalUrl, hostedPortalUrl, origin])

    vi.stubEnv('MODE', 'production')

    try {
      expect(await loadSettings()).toMatchObject({ trustedPortals: [origin], defaultPortal: null })
      expect(await trustedPortals()).toEqual([hostedPortalUrl, origin])
      expect(await defaultPortal()).toBe(hostedPortalUrl)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('shows the hosted portal a wallet an earlier build set up at the local one, as one at no portal', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${portalUrl}/#secret`,
    })
    const opened: string[] = []
    const createTab = vi
      .spyOn((await import('wxt/browser')).browser.tabs, 'create')
      .mockImplementation(async ({ url }) => {
        if (url) opened.push(url)
        return {} as never
      })

    try {
      expect(await signInSeeds(hostedPortalUrl)).toMatchObject([{ miniscriptWallets: [] }])

      // A release build reads the state the earlier build saved.
      await lock()
      vi.stubEnv('MODE', 'production')
      await unlock(vaultPassword)

      expect(await signInSeeds(hostedPortalUrl)).toMatchObject([
        { miniscriptWallets: [{ walletId: wallet.id, name: 'Vault' }] },
      ])
      expect(
        await signInToPortal(walletId, hostedPortalUrl, challenge(Date.now(), hostedPortalUrl)),
      ).toMatchObject({ wallets: [{ walletId: wallet.id, inviteLink: null, backup: null }] })
      expect((await miniscriptDetails(wallet.id)).portalLinked).toBe(false)

      // Saffron's own portal sets it up, and no tab opens at the link the build may not trust.
      await openInPortal(wallet.id)
      expect(opened).toEqual([expect.stringContaining(`${hostedPortalUrl}/?open=`)])
    } finally {
      createTab.mockRestore()
    }
  })

  it('shows a portal the miniscript wallets whose invite link is its own, and those with none', async () => {
    await addMiniscriptWallet({
      name: 'Here',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${origin}/#here`,
    })
    await addMiniscriptWallet({
      name: 'Elsewhere',
      parentWalletId: walletId,
      text: await miniscriptWalletText(20),
      inviteLink: `${portalUrl}/#there`,
    })
    await addMiniscriptWallet({
      name: 'Unset',
      parentWalletId: walletId,
      text: await miniscriptWalletText(30),
    })

    const answer = call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      seeds: [{ miniscriptWallets: [{ name: 'Here' }, { name: 'Unset' }] }],
    })
    await approve(requestId, { walletId })

    const { wallets } = (await answer) as { wallets: { name: string; inviteLink: string | null }[] }

    // The portal holds each link to the wallet Saffron keeps it for, so one with a link comes as
    // its backup keeps it.
    expect(wallets).toEqual([
      expect.objectContaining({
        name: 'Here',
        inviteLink: `${origin}/#here`,
        backup: {
          name: 'Here',
          network: 'regtest',
          descriptor: expect.stringContaining('older(10)'),
          keyNames: expect.any(Array),
          createdAtHeight: expect.any(Number),
        },
      }),
      expect.objectContaining({ name: 'Unset', inviteLink: null, backup: null }),
    ])
  })

  it('shares only the wallets shown at sign-in', async () => {
    const answer = call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin)
    const requestId = await waitingRequest()

    await approvalView(requestId)
    await addMiniscriptWallet({
      parentWalletId: walletId,
      name: 'Added later',
      text: await miniscriptWalletText(10),
    })

    await expect(approve(requestId, { walletId })).rejects.toThrow('wallets changed')
    expect(await trustedPortals()).not.toContain(origin)
    await rejectApproval(requestId)
    await failureOf(answer)
  })

  it('asks for a fresh sign-in if the portal was removed after review', async () => {
    await trustPortal(origin)

    const answer = failureOf(
      call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin),
    )
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({ trusted: true })
    await forgetPortal(origin)
    const approval = approve(requestId, { walletId })
    await expect(approval).rejects.toThrow(StaleReviewError)
    await expect(approval).rejects.toThrow(askSiteAgain)
    expect(await trustedPortals()).not.toContain(origin)
    await rejectApproval(requestId)
    expect(await answer).toEqual(rejectedInSaffron)
  })

  it('grants no trust when a lock interrupts a new sign-in', async () => {
    const answer = call('signInToPortal', { challenge: challenge(Date.now(), origin) }, origin)
    const requestId = await waitingRequest()

    await approvalView(requestId)
    const signing = await import('../src/background/services/portal-signing')
    const sign = signing.signInToPortal
    vi.spyOn(signing, 'signInToPortal').mockImplementationOnce(async (...args) => {
      const signed = await sign(...args)

      await lock()
      return signed
    })

    await expect(approve(requestId, { walletId })).rejects.toThrow(LockedError)
    expect(await trustedPortals()).not.toContain(origin)
    await rejectApproval(requestId)
    await failureOf(answer)
  })

  it('refuses a sign-in that expired while its window was open', async () => {
    const answer = call('signInToPortal', { challenge: challenge(Date.now() - 299_500) }, portalUrl)
    const requestId = await waitingRequest()

    await approvalView(requestId)
    await new Promise((resolve) => setTimeout(resolve, 1_000))

    await expect(approve(requestId, { walletId })).rejects.toThrow(expiredSignInMessage)
    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })
})

describe('setUpMiniscriptWallet', () => {
  it('refuses a wallet that is at another portal', async () => {
    const elsewhere = await addMiniscriptWallet({
      name: 'Elsewhere',
      parentWalletId: walletId,
      text: await miniscriptWalletText(20),
      inviteLink: `${portalUrl}/#there`,
    })

    await trustPortal(origin)

    const answer = failureOf(call('setUpMiniscriptWallet', { walletId: elsewhere.id }, origin))
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'portal-set-up',
      problem: walletElsewhereMessage,
    })
    await expect(approve(requestId, { walletId })).rejects.toThrow(walletElsewhereMessage)
    await rejectApproval(requestId)
    await answer
  })
})

describe('proveMiniscriptKey', () => {
  it("signs the statement with the key's own account key", async () => {
    const { key } = await miniscriptKey(walletId)
    const answer = call('proveMiniscriptKey', { network: 'regtest', key, statement }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toEqual({
      kind: 'miniscript-proof',
      origin: portalUrl,
      network: 'regtest',
      key,
      slot: 1,
      statement,
      seed: { walletId, name: 'Wallet 1' },
      problem: null,
    })

    await approve(requestId, { walletId })

    const { signature } = (await answer) as { signature: string }
    const publicKey = extendedKeyPublicKey(key.slice(key.indexOf(']') + 1), networks.regtest)

    expect(verifyLegacyMessage(statement, signature, publicKey)).toBe(true)
  })

  it.each(['review', 'signing'])('gives no proof to a portal removed during %s', async (stage) => {
    const key = (await miniscriptKey(walletId)).key

    await trustPortal(origin)

    const proving = failureOf(
      call(
        'proveMiniscriptKey',
        { network: 'regtest', key, statement: statementAt(origin) },
        origin,
      ),
    )
    const requestId = await waitingRequest()

    await approvalView(requestId)
    const signing = await import('../src/background/services/portal-signing')
    const prove = signing.proveKey
    const proof = vi.spyOn(signing, 'proveKey')

    if (stage === 'review') await forgetPortal(origin)
    else {
      proof.mockImplementationOnce(async (...args) => {
        const signature = await prove(...args)

        await forgetPortal(origin)
        return signature
      })
    }

    await expect(approve(requestId, { walletId })).rejects.toThrow(untrustedPortalMessage)
    expect(proof).toHaveBeenCalledTimes(stage === 'review' ? 0 : 1)
    await rejectApproval(requestId)
    expect(await proving).toEqual(rejectedInSaffron)
  })

  it('says when no seed holds the key, and signs nothing', async () => {
    const other = await mnemonicToSeed(otherMnemonic, '')
    const key = keyExpressionAt(other, "m/87'/1'/0'", networks.regtest)
    const answer = call('proveMiniscriptKey', { network: 'regtest', key, statement }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({ seed: null, problem: keyNotHeldMessage })
    await expect(approve(requestId, { walletId })).rejects.toThrow(keyNotHeldMessage)
    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it('refuses other sites, keys off BIP87, and anything but a member statement', async () => {
    const { key } = await miniscriptKey(walletId)
    const offPath = key.replace("/87'/1'/0'", "/84'/1'/0'")

    expect(
      (await failureOf(call('proveMiniscriptKey', { network: 'regtest', key, statement }, origin)))
        .code,
    ).toBe(providerErrorCodes.invalidParams)
    expect(
      (
        await failureOf(
          call('proveMiniscriptKey', { network: 'regtest', key: offPath, statement }, portalUrl),
        )
      ).message,
    ).toContain("87'/1'")
    expect(
      (
        await failureOf(
          call(
            'proveMiniscriptKey',
            { network: 'regtest', key, statement: 'Sign this' },
            portalUrl,
          ),
        )
      ).message,
    ).toBe("statement must be the portal's member statement")
    expect(await openWindows()).toBe(0)
  })

  // Only the spelling Saffron shares is a key it proves, so no seed derives for any other.
  it.each(refusedSpellings)(
    'refuses a key a seed holds, written with %s',
    async (_name, respell) => {
      const { key } = await miniscriptKey(walletId)
      const respelled = respell(key)

      expect(respelled).not.toBe(key)
      expect(
        await failureOf(
          call('proveMiniscriptKey', { network: 'regtest', key: respelled, statement }, portalUrl),
        ),
      ).toEqual({
        code: providerErrorCodes.invalidParams,
        message: "key must be a key Saffron shares, [fingerprint/87'/1'/n']xpub",
      })
      expect(await openWindows()).toBe(0)
    },
  )

  // A proof names the portal its members check it at, so a portal can't get one to post at another.
  it('refuses a statement written for another portal', async () => {
    const { key } = await miniscriptKey(walletId)

    await trustPortal(origin)

    expect(
      await failureOf(call('proveMiniscriptKey', { network: 'regtest', key, statement }, origin)),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `This statement is for ${portalUrl}, not ${origin}.`,
    })
    expect(
      (
        await failureOf(
          call(
            'proveMiniscriptKey',
            { network: 'regtest', key, statement: statementAt('http://localhost:5174') },
            portalUrl,
          ),
        )
      ).message,
    ).toBe(`This statement is for http://localhost:5174, not ${portalUrl}.`)
    expect(await openWindows()).toBe(0)
  })
})

describe('bundled getMiniscriptKey proof, draft handoffs and inline backup', () => {
  it('shares the key and signs the member statement in one approval for a trusted portal', async () => {
    const { key } = await miniscriptKey(walletId)
    const answer = call('getMiniscriptKey', { network: 'regtest', statement }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'miniscript-key',
      origin: portalUrl,
      proof: { slot: 1, statement },
    })

    await approve(requestId, { walletId })

    const result = (await answer) as { key: string; signature?: string }

    expect(result.key).toBe(key)
    expect(result.signature).toBeTypeOf('string')
    expect(
      verifyLegacyMessage(
        statement,
        result.signature ?? '',
        extendedKeyPublicKey(key.slice(key.indexOf(']') + 1), networks.regtest),
      ),
    ).toBe(true)
  })

  it('refuses a bundled statement from an untrusted portal or for another portal', async () => {
    expect(
      await failureOf(
        call('getMiniscriptKey', { network: 'regtest', statement: statementAt(origin) }, origin),
      ),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: untrustedPortalMessage,
    })

    await trustPortal(origin)
    expect(
      await failureOf(call('getMiniscriptKey', { network: 'regtest', statement }, origin)),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `This statement is for ${portalUrl}, not ${origin}.`,
    })
  })

  it('redeems a one-time spend draft handoff only once and only for the portal it belongs to', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678`,
    })
    const opened: string[] = []
    const createTab = vi
      .spyOn((await import('wxt/browser')).browser.tabs, 'create')
      .mockImplementation(async ({ url }) => {
        if (url) opened.push(url)
        return {} as never
      })

    try {
      const draft = {
        kind: 'bitcoin' as const,
        recipient: 'bcrt1qexample',
        amount: '0.1',
        sendMax: false,
        pathIndex: 0,
        fee: 'normal' as const,
      }

      await openInPortal(wallet.id, draft)
      expect(opened).toHaveLength(1)

      const url = new URL(opened[0] ?? '')
      const handoff = url.searchParams.get('draft')

      expect(handoff).toBeTruthy()
      expect(url.toString()).not.toContain('bcrt1qexample')

      const built = await builtWallet(wallet.id)

      await trustPortal(origin)
      await expect(call('openMiniscriptDraft', { handoff, ...built }, origin)).rejects.toThrow(
        expiredHandoffMessage,
      )

      // The portal keeps no coin locks, so the draft takes along the coins locked here by then.
      const locked = `${'a'.repeat(64)}:1`

      const { network } = await loadSettings()

      await updateAccountState(wallet.id, network, (current) => ({
        ...current,
        lockedOutpoints: [locked],
      }))
      await openInPortal(wallet.id, draft)
      const secondHandoff = new URL(opened[1] ?? '').searchParams.get('draft')

      expect(
        await call('openMiniscriptDraft', { handoff: secondHandoff, ...built }, portalUrl),
      ).toEqual({
        draft: { ...draft, lockedOutpoints: [locked] },
      })
      await expect(
        call('openMiniscriptDraft', { handoff: secondHandoff, ...built }, portalUrl),
      ).rejects.toThrow(expiredHandoffMessage)
    } finally {
      createTab.mockRestore()
    }
  })

  // A lock removes the handoffs. The write of a new one puts back what it read before, so a lock
  // that lands while it is written would leave them all behind it, with the payment a draft names.
  it('keeps no handoff, nor the payment in it, that Saffron locked while storing', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678`,
    })
    const { browser } = await import('wxt/browser')
    const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async () => ({}) as never)
    const write = browser.storage.session.set.bind(browser.storage.session)
    let markHeld = () => {}
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      markHeld = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const storing = vi.spyOn(browser.storage.session, 'set').mockImplementation(async (items) => {
      if (sessionKeys.portalHandoffs in items) {
        markHeld()
        await released
      }

      return write(items)
    })

    try {
      const opening = openInPortal(wallet.id, {
        kind: 'bitcoin',
        recipient: 'bcrt1qexample',
        amount: '0.1',
        sendMax: false,
        pathIndex: 0,
        fee: 'normal',
      })

      await held
      await lock()
      release()

      await expect(opening).rejects.toBeInstanceOf(LockedError)
      expect(await browser.storage.session.get(sessionKeys.portalHandoffs)).toEqual({})
      expect(createTab).not.toHaveBeenCalled()
    } finally {
      storing.mockRestore()
      createTab.mockRestore()
    }
  })

  // Redeeming one handoff writes the others back, a payment still waiting among them.
  it('keeps no other handoff that Saffron locked while one was redeemed', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678`,
    })
    const { browser } = await import('wxt/browser')
    const opened: string[] = []
    const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async ({ url }) => {
      if (url) opened.push(url)

      return {} as never
    })
    const payment = {
      kind: 'bitcoin' as const,
      recipient: 'bcrt1qexample',
      amount: '0.1',
      sendMax: false,
      pathIndex: 0,
      fee: 'normal' as const,
    }

    await openInPortal(wallet.id, payment)
    await openInPortal(wallet.id, payment)

    const [first, second] = opened.map((url) => new URL(url).searchParams.get('draft'))
    const built = await builtWallet(wallet.id)
    const write = browser.storage.session.set.bind(browser.storage.session)
    let markHeld = () => {}
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      markHeld = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const storing = vi.spyOn(browser.storage.session, 'set').mockImplementation(async (items) => {
      if (sessionKeys.portalHandoffs in items) {
        markHeld()
        await released
      }

      return write(items)
    })

    try {
      const redeeming = call('openMiniscriptDraft', { handoff: first, ...built }, portalUrl)

      await held
      await lock()
      release()

      await expect(redeeming).rejects.toThrow()
      expect(await browser.storage.session.get(sessionKeys.portalHandoffs)).toEqual({})
      expect(second).toBeTruthy()
    } finally {
      storing.mockRestore()
      createTab.mockRestore()
    }
  })

  // An invite link can come to hold another wallet, as when its relay started fresh and someone
  // set one up under it. The draft's path, amount and locked coins are the first wallet's.
  it('hands a spend draft only to the wallet it was drafted for, and spends the handoff', async () => {
    const inviteLink = `${portalUrl}/#secret12345678901234567890123456789012345678`
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink,
    })
    const other = await addMiniscriptWallet({
      name: 'Other',
      parentWalletId: walletId,
      text: await miniscriptWalletText(20),
    })
    const opened: string[] = []
    const createTab = vi
      .spyOn((await import('wxt/browser')).browser.tabs, 'create')
      .mockImplementation(async ({ url }) => {
        if (url) opened.push(url)
        return {} as never
      })

    try {
      await openInPortal(wallet.id, {
        kind: 'bitcoin',
        recipient: 'bcrt1qexample',
        amount: '0.1',
        sendMax: false,
        pathIndex: 0,
        fee: 'normal',
      })

      const handoff = new URL(opened[0] ?? '').searchParams.get('draft')
      const built = await builtWallet(wallet.id)
      const shown = await builtWallet(other.id)

      // No descriptor, or a blank one, names no wallet, and leaves the handoff for the page's next
      // call to use.
      for (const unnamed of [{}, { descriptor: '' }, { descriptor: ' \n' }]) {
        expect(
          await failureOf(
            call('openMiniscriptDraft', { handoff, network: 'regtest', ...unnamed }, portalUrl),
          ),
        ).toEqual({
          code: providerErrorCodes.invalidParams,
          message: "descriptor must be the wallet's descriptor",
        })
      }

      expect(
        await failureOf(
          call('openMiniscriptDraft', { handoff, ...built, network: 'mainnet' }, portalUrl),
        ),
      ).toMatchObject({ code: providerErrorCodes.unsupportedNetwork })
      await expect(call('openMiniscriptDraft', { handoff, ...shown }, portalUrl)).rejects.toThrow(
        draftForAnotherWalletMessage,
      )
      await expect(call('openMiniscriptDraft', { handoff, ...built }, portalUrl)).rejects.toThrow(
        expiredHandoffMessage,
      )
    } finally {
      createTab.mockRestore()
    }
  })

  // Send says which portal gets the payment, and the wallet with it when the wallet is at none.
  // The default portal or the wallet's link may change while Send is open, and the payment goes
  // to no portal Send didn't show.
  it('hands a payment only to the portal Send showed for it', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
    })
    const payment = {
      kind: 'bitcoin' as const,
      recipient: 'bcrt1qexample',
      amount: '0.1',
      sendMax: false,
      pathIndex: 0,
      fee: 'normal' as const,
    }
    const { browser } = await import('wxt/browser')
    const opened: string[] = []
    const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async ({ url }) => {
      if (url) opened.push(url)
      return {} as never
    })

    try {
      const atDefault = { origin: portalUrl, shared: false }

      await expect(
        openInPortal(wallet.id, payment, { origin: 'https://other.example', shared: false }),
      ).rejects.toThrow(portalChangedMessage)
      expect(opened).toEqual([])
      expect(await browser.storage.session.get(sessionKeys.portalHandoffs)).toEqual({})

      await openInPortal(wallet.id, payment, atDefault)
      expect(opened).toHaveLength(1)
      expect(new URL(opened[0] ?? '').origin).toBe(portalUrl)

      // At that portal since, as after the first payment handed over: Send said the portal would
      // get the wallet, and it has it, so the next payment goes to its invite link.
      await keepInviteLink(wallet, `${portalUrl}/#secret`, null)
      await openInPortal(wallet.id, payment, atDefault)
      expect(opened).toHaveLength(2)
      expect(new URL(opened[1] ?? '').searchParams.has('draft')).toBe(true)

      // Send said the wallet was at another portal, which this payment would not go to.
      await expect(
        openInPortal(wallet.id, payment, { origin: 'https://other.example', shared: true }),
      ).rejects.toThrow(portalChangedMessage)
      expect(opened).toHaveLength(2)
    } finally {
      createTab.mockRestore()
    }
  })

  it('refuses a spend draft once the wallet is at another portal', async () => {
    const inviteLink = `${portalUrl}/#secret12345678901234567890123456789012345678`
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink,
    })
    const opened: string[] = []
    const createTab = vi
      .spyOn((await import('wxt/browser')).browser.tabs, 'create')
      .mockImplementation(async ({ url }) => {
        if (url) opened.push(url)
        return {} as never
      })

    try {
      await openInPortal(wallet.id, {
        kind: 'bitcoin',
        recipient: 'bcrt1qexample',
        amount: '0.1',
        sendMax: false,
        pathIndex: 0,
        fee: 'normal',
      })

      const handoff = new URL(opened[0] ?? '').searchParams.get('draft')

      await keepInviteLink(
        { id: wallet.id, inviteLink },
        `${origin}/#secret12345678901234567890123456789012345678`,
        null,
      )

      await expect(
        call('openMiniscriptDraft', { handoff, ...(await builtWallet(wallet.id)) }, portalUrl),
      ).rejects.toThrow(walletElsewhereMessage)
    } finally {
      createTab.mockRestore()
    }
  })

  it('checks typed contact lanes, lookalikes and duplicate contacts before handing off a draft', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678`,
    })
    const contact = await saveContact({
      name: 'Alice',
      bitcoinAddress: externalAddress,
      ordinalsAddress: null,
    })
    const recipient = externalAddress.toUpperCase()
    const inscription = {
      kind: 'inscription' as const,
      recipient,
      inscriptionId: `${'b'.repeat(64)}i0`,
      outpoint: `${'a'.repeat(64)}:0`,
      pathIndex: 0,
      fee: 'normal' as const,
    }
    const bitcoin = {
      kind: 'bitcoin' as const,
      recipient,
      amount: '0.1',
      sendMax: false,
      pathIndex: 0,
      fee: 'normal' as const,
    }
    const { browser } = await import('wxt/browser')
    const createTab = vi.spyOn(browser.tabs, 'create').mockResolvedValue({} as never)
    try {
      const first = await openInPortal(wallet.id, inscription)
      expect(first).toMatchObject({
        kind: 'inscription',
        recipient,
        check: { kind: 'contact', contactName: 'Alice', lane: 'bitcoin' },
      })
      await saveContact({ ...contact, name: 'Alice and Bob' })
      const renamed = await openInPortal(wallet.id, inscription, undefined, first ?? undefined)
      expect(renamed?.check).toEqual({
        kind: 'contact',
        contactName: 'Alice and Bob',
        lane: 'bitcoin',
      })
      expect(createTab).not.toHaveBeenCalled()
      expect(await openInPortal(wallet.id, inscription, undefined, renamed ?? undefined)).toBeNull()
      const opened = new URL(createTab.mock.calls[0]?.[0]?.url ?? '')
      expect(
        await call(
          'openMiniscriptDraft',
          { handoff: opened.searchParams.get('draft'), ...(await builtWallet(wallet.id)) },
          portalUrl,
        ),
      ).toEqual({ draft: { ...inscription, lockedOutpoints: [] } })

      const similar = await openInPortal(wallet.id, { ...bitcoin, recipient: externalLookalike })
      expect(similar?.check).toEqual({
        kind: 'lookalike',
        similar: externalAddress,
        similarLabel: 'Alice and Bob',
        similarIsOwn: false,
      })
      await saveContact({ ...contact, bitcoinAddress: null, ordinalsAddress: externalAddress })
      expect((await openInPortal(wallet.id, bitcoin))?.check).toEqual({
        kind: 'contact',
        contactName: 'Alice',
        lane: 'ordinals',
      })

      // Earlier address books could contain two spellings of the same Bech32 address.
      await updateWalletState((state) => ({
        state: {
          ...state,
          addressBook: {
            ...state.addressBook,
            regtest: [contact, { ...contact, id: 'duplicate', name: 'Bob' }],
          },
        },
        result: undefined,
      }))
      await expect(openInPortal(wallet.id, bitcoin)).rejects.toThrow(ambiguousContactMessage)
      expect(createTab).toHaveBeenCalledTimes(1)
    } finally {
      createTab.mockRestore()
    }
  })

  it('marks backup complete immediately when added with backupConfirmed', async () => {
    const summary = await addMiniscriptWallet({
      name: 'Backed',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
      backupConfirmed: true,
    })

    expect(summary.backupStep).toBeNull()
  })
})

describe('proveMiniscriptHandoff', () => {
  it("proves the wallet's opening key once between open and keep, with no window", async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
    })
    const answer = call('setUpMiniscriptWallet', { walletId: wallet.id }, portalUrl)
    const requestId = await waitingRequest()

    await approvalView(requestId)
    await approve(requestId, { walletId: wallet.id })

    const { handoff } = (await answer) as { handoff: string }
    const opened = (await call('openMiniscriptWallet', { handoff }, portalUrl)) as {
      key: string
    }

    // Malformed or cross-portal statements are refused before the handoff is touched.
    expect(
      await failureOf(
        call('proveMiniscriptHandoff', { handoff, statement: 'not a statement' }, portalUrl),
      ),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
    expect(
      await failureOf(
        call('proveMiniscriptHandoff', { handoff, statement: statementAt(origin) }, portalUrl),
      ),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `This statement is for ${origin}, not ${portalUrl}.`,
    })

    const { signature } = (await call(
      'proveMiniscriptHandoff',
      { handoff, statement },
      portalUrl,
    )) as { signature: string }
    const publicKey = extendedKeyPublicKey(
      opened.key.slice(opened.key.indexOf(']') + 1),
      networks.regtest,
    )

    expect(verifyLegacyMessage(statement, signature, publicKey)).toBe(true)
    expect(await openWindows()).toBe(0)

    // Keep still succeeds after a single handoff proof.
    expect(
      await call(
        'keepMiniscriptInviteLink',
        { handoff, inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678` },
        portalUrl,
      ),
    ).toEqual({ name: 'Vault' })
  })

  it('refuses proving before open, twice, after keep, on a draft, or from another portal', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
    })
    const makeOpenHandoff = async () => {
      const { browser } = await import('wxt/browser')
      let url = ''
      const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async (created) => {
        url = created.url ?? ''
        return {} as never
      })

      try {
        await openInPortal(wallet.id)

        return new URL(url).searchParams.get('open') ?? ''
      } finally {
        createTab.mockRestore()
      }
    }

    // Before openMiniscriptWallet: rejected and spent.
    const early = await makeOpenHandoff()

    await expect(
      call('proveMiniscriptHandoff', { handoff: early, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)
    await expect(call('openMiniscriptWallet', { handoff: early }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )

    // Second prove attempt: rejected and spent (keep after it also fails).
    const twice = await makeOpenHandoff()

    await call('openMiniscriptWallet', { handoff: twice }, portalUrl)
    await call('proveMiniscriptHandoff', { handoff: twice, statement }, portalUrl)
    await expect(
      call('proveMiniscriptHandoff', { handoff: twice, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)
    await expect(
      call(
        'keepMiniscriptInviteLink',
        { handoff: twice, inviteLink: `${portalUrl}/#s` },
        portalUrl,
      ),
    ).rejects.toThrow(expiredHandoffMessage)

    // Wrong trusted portal: rejected and spent.
    const wrongPortal = await makeOpenHandoff()

    await trustPortal(origin)
    await call('openMiniscriptWallet', { handoff: wrongPortal }, portalUrl)
    await expect(
      call(
        'proveMiniscriptHandoff',
        { handoff: wrongPortal, statement: statementAt(origin) },
        origin,
      ),
    ).rejects.toThrow(expiredHandoffMessage)
    await expect(
      call('proveMiniscriptHandoff', { handoff: wrongPortal, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)

    // After keep: rejected.
    const kept = await makeOpenHandoff()

    await call('openMiniscriptWallet', { handoff: kept }, portalUrl)
    await call(
      'keepMiniscriptInviteLink',
      { handoff: kept, inviteLink: `${portalUrl}/#secret12345678901234567890123456789012345678` },
      portalUrl,
    )
    await expect(
      call('proveMiniscriptHandoff', { handoff: kept, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)

    // Draft handoff: never allowed to prove.
    const { browser } = await import('wxt/browser')
    let draftUrl = ''
    const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async (created) => {
      draftUrl = created.url ?? ''
      return {} as never
    })

    try {
      await openInPortal(wallet.id, {
        kind: 'bitcoin',
        recipient: 'bcrt1qexample',
        amount: '0.1',
        sendMax: false,
        pathIndex: 0,
        fee: 'normal',
      })
    } finally {
      createTab.mockRestore()
    }

    const draftHandoff = new URL(draftUrl).searchParams.get('draft') ?? ''

    await expect(
      call('proveMiniscriptHandoff', { handoff: draftHandoff, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)
  })

  it('refuses proving once the wallet moved to another portal or Saffron locked', async () => {
    const wallet = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId: walletId,
      text: await miniscriptWalletText(10),
    })
    const { browser } = await import('wxt/browser')
    const urls: string[] = []
    const createTab = vi.spyOn(browser.tabs, 'create').mockImplementation(async ({ url }) => {
      if (url) urls.push(url)
      return {} as never
    })

    try {
      await openInPortal(wallet.id)
      await openInPortal(wallet.id)
    } finally {
      createTab.mockRestore()
    }

    const [moved, lockedHandoff] = urls.map((url) => new URL(url).searchParams.get('open') ?? '')

    await call('openMiniscriptWallet', { handoff: moved }, portalUrl)
    await keepInviteLink(wallet, `${origin}/#secret12345678901234567890123456789012345678`, null)
    await expect(
      call('proveMiniscriptHandoff', { handoff: moved, statement }, portalUrl),
    ).rejects.toThrow(walletElsewhereMessage)

    await lock()
    await expect(
      call('proveMiniscriptHandoff', { handoff: lockedHandoff, statement }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)
  })
})
