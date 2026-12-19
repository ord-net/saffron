import { localFakesApiKey, localFakesPort, startFakeUpstreams } from './fakes.ts'

// The curated list and the market for a local regtest API (`pnpm --filter @saffron/api dev`), which
// reads its galleries from the regtest ord. An end-to-end spec sets what these serve with
// PUT /control.
const upstreams = await startFakeUpstreams({
  port: localFakesPort,
  apiKey: localFakesApiKey,
  control: true,
})

// An empty list is refused, and the API answers nothing until it has read one, so the run starts
// with a collection that holds nothing.
upstreams.list.set([
  { slug: 'regtest-sample', name: 'Regtest sample', type: 'parent', ids: [`${'0'.repeat(64)}i0`] },
])

console.log(`The fake list and market are at ${new URL(upstreams.marketUrl).origin}`)
