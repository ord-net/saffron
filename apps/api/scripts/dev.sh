#!/bin/sh
# The API for regtest, at http://127.0.0.1:8789. It reads its galleries from the local regtest ord,
# and the curated list and the market, every 2 seconds, from the fakes that
# `pnpm --filter @saffron/api dev:fakes` serves. Their port and key are `localFakesPort` and
# `localFakesApiKey` in test/fakes.ts.
set -eu

fakes=http://127.0.0.1:8790

exec pnpm exec wrangler dev --ip 127.0.0.1 --port 8789 --inspector-port 9231 \
  --persist-to .wrangler/regtest \
  --var NETWORK:regtest \
  --var "COLLECTIONS_URL:$fakes/list/collections.json" \
  --var "MARKET_URL:$fakes/market" \
  --var MARKET_API_KEY:saffron-local-fakes \
  --var REFRESH_SECONDS:2
