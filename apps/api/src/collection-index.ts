import { DurableObject } from 'cloudflare:workers'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  type CollectionCatalog,
  type CollectionMembers,
  type CollectionSummary,
  chunksOf,
  defaultTimeoutMilliseconds,
  fetchWithoutRedirects,
  type MemberLookup,
  readAnswer,
} from '@saffron/chain'
import { hex } from '@scure/base'
import { curatedKinds, maximumCuratedListBytes, parseCuratedList } from './catalog'
import { type Env, type Settings, settingsOf } from './env'
import { galleryItemsOf } from './galleries'
import { floorsOf } from './market'
import { membersOf, versionOf } from './membership'

const galleriesPerRound = 25
const galleryPaceMilliseconds = 2_000
// A statement's bound text is limited, and an ID is about 70 bytes, so this many are 1.4 MB.
const galleryItemsPerStatement = 20_000
const parentRank = curatedKinds.indexOf('parent')

type StateKey = 'listDueAt' | 'listEtag' | 'stagedHash' | 'appliedHash' | 'marketDueAt'

const schema = `
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS staged (slug TEXT PRIMARY KEY, name TEXT NOT NULL, rank INTEGER NOT NULL, ids TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS collections (slug TEXT PRIMARY KEY, name TEXT NOT NULL, rank INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS floors (slug TEXT PRIMARY KEY, floor INTEGER, read_at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS collection_parents (parent TEXT NOT NULL, slug TEXT NOT NULL, PRIMARY KEY (parent, slug)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS collection_galleries (gallery INTEGER NOT NULL, slug TEXT NOT NULL, PRIMARY KEY (gallery, slug)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS galleries (number INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS gallery_items (item TEXT NOT NULL, gallery INTEGER NOT NULL, PRIMARY KEY (item, gallery)) WITHOUT ROWID;
`

// One network's collections: the curated list as last applied, the items of every gallery it
// lists, and each collection's floor as the market last gave it, with when.
//
// A new list is staged first and applied only once every gallery it lists is indexed and every
// collection in it has a floor read, so the catalog and the answers about members always come
// from one list. Until the first list is applied, there is nothing to answer.
export class CollectionIndex extends DurableObject<Env> {
  private roundRunning = false
  private cachedCatalogJson: string | null = null

  constructor(context: DurableObjectState, env: Env) {
    super(context, env)
    this.sql.exec(schema)
  }

  async catalogJson(): Promise<string | null> {
    await this.start()

    if (this.cachedCatalogJson !== null) return this.cachedCatalogJson

    const snapshot = this.snapshot()

    if (!snapshot) return null

    const collections = this.sql
      .exec<CollectionSummary>(
        'SELECT slug, collections.name, floors.floor FROM collections JOIN floors USING (slug) ORDER BY slug',
      )
      .toArray()
    const catalog: CollectionCatalog = { ...snapshot, collections }

    this.cachedCatalogJson = JSON.stringify(catalog)

    return this.cachedCatalogJson
  }

  async members(lookups: MemberLookup[]): Promise<CollectionMembers | null> {
    await this.start()

    const snapshot = this.snapshot()

    if (!snapshot) return null

    return { version: snapshot.version, members: membersOf(this.sql, lookups) }
  }

  // The list and the market each fail on their own and are due again a refresh later, and the
  // galleries left are read in the next round. Nothing is tried twice in a round, and no step's
  // failure fails the alarm: one that failed would run again at once.
  override async alarm(): Promise<void> {
    this.roundRunning = true

    try {
      await this.round(settingsOf(this.env))
    } finally {
      this.roundRunning = false
    }
  }

  private async round(settings: Settings): Promise<void> {
    const listDue = await this.step('listDueAt', settings, async () => {
      await this.readList(settings)

      return Date.now() + settings.refreshMilliseconds
    })
    const galleriesLeft = await this.indexGalleries(settings)
    const marketDue = await this.step('marketDueAt', settings, () => this.readMarket(settings))
    const galleriesDue = galleriesLeft ? Date.now() + galleryPaceMilliseconds : marketDue

    await this.ctx.storage.setAlarm(Math.min(listDue, galleriesDue, marketDue))
  }

  // The first request starts the rounds, which then keep themselves going. No alarm is set while
  // one runs, and a request then writes nothing: the round sets the next.
  private async start(): Promise<void> {
    if (this.roundRunning) return
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now())
  }

  // `asOf` is when the floor read longest ago was read, so every floor is at least that fresh.
  private snapshot(): { version: string; asOf: number } | null {
    const appliedHash = this.textOf('appliedHash')

    if (appliedHash === null) return null

    const { asOf } = this.sql
      .exec<{ asOf: number }>(
        'SELECT MIN(read_at) AS asOf FROM collections JOIN floors USING (slug)',
      )
      .one()

    return { version: versionOf(appliedHash), asOf }
  }

  // Runs a step that is due and keeps when it is due next. A step that has nothing to do yet
  // answers null, and is asked again in the next round.
  private async step(
    dueKey: 'listDueAt' | 'marketDueAt',
    settings: Settings,
    run: () => Promise<number | null>,
  ): Promise<number> {
    const due = Number(this.textOf(dueKey) ?? 0)

    if (due > Date.now()) return due

    const next = await run().catch((error: unknown) => {
      console.error(`${dueKey} failed: ${(error as Error).message}`)

      return Date.now() + settings.refreshMilliseconds
    })

    if (next === null) return Date.now() + settings.refreshMilliseconds

    this.put(dueKey, String(next))

    return next
  }

  // The curated list, when it changed. One that is malformed is refused whole, and the list in
  // use stays.
  private async readList(settings: Settings): Promise<void> {
    const etag = this.textOf('listEtag')
    const response = await fetchWithoutRedirects(settings.collectionsUrl, {
      cache: 'no-store',
      headers: etag === null ? {} : { 'If-None-Match': etag },
      signal: AbortSignal.timeout(defaultTimeoutMilliseconds),
    })

    if (response.status === 304) return
    if (!response.ok) throw new Error(`The curated list returned HTTP ${response.status}`)

    const text = await readAnswer(response, settings.collectionsUrl, maximumCuratedListBytes)
    const hash = hex.encode(sha256(new TextEncoder().encode(text)))

    if (hash === this.textOf('appliedHash')) this.unstage()
    else if (hash !== this.textOf('stagedHash')) this.stage(text, hash)

    this.put('listEtag', response.headers.get('etag'))
  }

  private stage(text: string, hash: string): void {
    const list = parseCuratedList(text)

    if (!list) throw new Error('The curated list is malformed')

    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM staged')

      for (const { slug, name, kind, ids } of list) {
        this.sql.exec(
          'INSERT INTO staged (slug, name, rank, ids) VALUES (?, ?, ?, ?)',
          slug,
          name,
          curatedKinds.indexOf(kind),
          JSON.stringify(ids),
        )
      }

      this.put('stagedHash', hash)
    })
  }

  private unstage(): void {
    this.sql.exec('DELETE FROM staged')
    this.put('stagedHash', null)
  }

  // Reads some of the staged list's galleries that aren't indexed yet, each once and for good,
  // since an inscription never changes. True while more are left.
  private async indexGalleries(settings: Settings): Promise<boolean> {
    const missing = this.missingGalleries()

    try {
      for (const galleryId of missing.slice(0, galleriesPerRound)) {
        this.storeGallery(galleryId, await galleryItemsOf(settings.ordUrl, galleryId))
      }
    } catch (error) {
      console.error(`Indexing a gallery failed: ${(error as Error).message}`)

      return false
    }

    return missing.length > galleriesPerRound
  }

  private missingGalleries(): string[] {
    return this.sql
      .exec<{ id: string }>(
        `SELECT DISTINCT listed.value AS id FROM staged, json_each(staged.ids) AS listed
         WHERE staged.rank <> ? AND listed.value NOT IN (SELECT id FROM galleries)`,
        parentRank,
      )
      .toArray()
      .map((gallery) => gallery.id)
  }

  private storeGallery(galleryId: string, items: readonly string[]): void {
    this.ctx.storage.transactionSync(() => {
      const { number } = this.sql
        .exec<{ number: number }>(
          'INSERT INTO galleries (id) VALUES (?) RETURNING number',
          galleryId,
        )
        .one()

      for (const chunk of chunksOf(items, galleryItemsPerStatement)) {
        this.sql.exec(
          'INSERT OR IGNORE INTO gallery_items (item, gallery) SELECT value, ? FROM json_each(?)',
          number,
          JSON.stringify(chunk),
        )
      }
    })
  }

  // Every collection's floor, the one read longest ago first, so the floors a failed round didn't
  // reach are the first the next one reads. What a round read is kept, a failed round's too, and
  // a staged list that is ready is applied once each of its collections has a floor.
  private async readMarket(settings: Settings): Promise<number | null> {
    const stagedReady = this.textOf('stagedHash') !== null && this.missingGalleries().length === 0

    if (!stagedReady && this.textOf('appliedHash') === null) return null

    const startedAt = Math.floor(Date.now() / 1_000)
    const { floors, failure } = await floorsOf(
      settings.marketUrl,
      settings.marketApiKey,
      this.slugsToPrice(stagedReady ? 'staged' : 'collections'),
    )

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT OR REPLACE INTO floors (slug, floor, read_at)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?)`,
        startedAt,
        JSON.stringify([...floors]),
      )

      if (stagedReady && this.unpricedStaged() === 0) this.applyStaged()

      this.sql.exec(
        'DELETE FROM floors WHERE slug NOT IN (SELECT slug FROM collections UNION SELECT slug FROM staged)',
      )
    })
    this.cachedCatalogJson = null

    if (failure) throw failure

    return Date.now() + settings.refreshMilliseconds
  }

  private slugsToPrice(table: 'staged' | 'collections'): string[] {
    return this.sql
      .exec<{ slug: string }>(
        `SELECT slug FROM ${table} LEFT JOIN floors USING (slug) ORDER BY floors.read_at, slug`,
      )
      .toArray()
      .map((collection) => collection.slug)
  }

  private unpricedStaged(): number {
    return this.sql
      .exec<{ unpriced: number }>(
        'SELECT COUNT(*) AS unpriced FROM staged WHERE slug NOT IN (SELECT slug FROM floors)',
      )
      .one().unpriced
  }

  private applyStaged(): void {
    this.sql.exec('DELETE FROM collections')
    this.sql.exec('DELETE FROM collection_parents')
    this.sql.exec('DELETE FROM collection_galleries')
    this.sql.exec('INSERT INTO collections (slug, name, rank) SELECT slug, name, rank FROM staged')
    this.sql.exec(
      `INSERT OR IGNORE INTO collection_parents (parent, slug)
       SELECT listed.value, staged.slug FROM staged, json_each(staged.ids) AS listed
       WHERE staged.rank = ?`,
      parentRank,
    )
    this.sql.exec(
      `INSERT OR IGNORE INTO collection_galleries (gallery, slug)
       SELECT galleries.number, staged.slug FROM staged, json_each(staged.ids) AS listed
       JOIN galleries ON galleries.id = listed.value
       WHERE staged.rank <> ?`,
      parentRank,
    )
    this.put('appliedHash', this.textOf('stagedHash'))
    this.unstage()
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql
  }

  private textOf(key: StateKey): string | null {
    const [kept] = this.sql
      .exec<{ value: string }>('SELECT value FROM state WHERE key = ?', key)
      .toArray()

    return kept?.value ?? null
  }

  private put(key: StateKey, value: string | null): void {
    if (value === null) this.sql.exec('DELETE FROM state WHERE key = ?', key)
    else this.sql.exec('INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)', key, value)
  }
}
