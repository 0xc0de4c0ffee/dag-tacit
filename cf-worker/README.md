# dag-tacit Cloudflare Worker

> **Status: experimental / not finalized.** R&D explorer/indexer, not an audited production service or source of truth. Deployment, D1/R2 layout, and limits may change.

Cloudflare Worker serving a Bitcoin → IPLD DAG-CBOR/CARv1 index: R2 immutable Block CARs, D1 CID/offset/UTXO index, SQLite Durable Object sync, edge caching, and rate limiting. See [architecture & pricing](./docs/architecture-and-pricing.md).

## Architecture

- **R2 (`CARS`)**: one immutable CARv1 per Tacit block at `cars/<blockCid>.car`; non-Tacit blocks produce no CAR and do not advance `tacit_index`/`parent_cid`.
- **D1 (`DB`)**: five tables `blocks`, `txs`, `raw_blobs`, `vouts`, `meta_stats`; stores CIDv1 + `(car_offset, car_len)` for O(1) R2 range reads (~2 KB per tx), cascade delete/reorg rollback, and atomic `json_each(?)` batching.
- **Sync (`SyncCoordinator` DO + cron watchdog)**: multi-RPC failover; verbosity-2 magic pre-scan using shared `txHasTacitEnvelopeStart()`, upgraded to verbosity-3 whenever a Tacit tx is present; `/admin/ingest` rejects malformed/strict-source-invalid data with `400`. Rollback checks up to `REORG_WINDOW` rows per page until it confirms a surviving tip or exhausts the index. Adaptive alarms: 15s catchup, 5m idle, 15-min cron watchdog; `POST /admin/notify` for `-blocknotify`.
- **Integrity**: R2 range reads and `/ipfs` verify CID SHA-256 digests before DAG-CBOR decode; gateway resolves raw `0x55` witness links. Direct npm imports (`@ipld/car`, `@ipld/dag-cbor`, `@noble/hashes`, `multiformats`, `dag-tacit`) are declared in `package.json`.
- **Security**: `API_LIMITER` (120 req/60s/IP including /health); regex/request validation before D1/R2; `/admin/*` bearer-token protected (`ADMIN_TOKEN`).

## API

### `/v1/*` (RPC/Esplora-shaped JSON)

| Route | Response |
|---|---|
| `GET /health`, `/v1/latest` | Sync height, latest Tacit block, counts/stats |
| `GET /v1/blocks`, `/v1/txs` | Paginated Tacit blocks/transactions (`limit`, `offset`, `beforeHeight`) |
| `GET /v1/block/:heightOrHashOrCid` | Bitcoin Core getblock(3)-shaped Tacit-only block + `cid`; `413` above 250 inline txs |
| `GET /v1/block/:id/txs[/:startIndex]` | Paginated RPC txs (25/page; range reads for large blocks) |
| `GET /v1/tx/:txidOrCid` | RPC tx JSON + `cid`; `/hex` returns raw BIP-144 text |
| `GET /v1/tx/:id/merkle-proof`, `/outspends` | Inclusion proof/header; output spend status |
| `GET /v1/utxo/:txid/:vout`, `/v1/address/:pubkey` | UTXO/script-index queries |
| `GET /v1/search/:query` | Height/hash/txid/CID/script search |

### `/ipfs/*` Gateway

- `GET /ipfs/:cidv1` — shallow DAG-CBOR as JSON (`?resolve=true` expands linked nodes, max 100-node fan-out)
- `?format=car` or `Accept: application/vnd.ipld.car` — immutable CARv1 (includes `HEAD` probe)
- `?format=dag-cbor` / `format=raw` or matching `Accept` — raw block bytes
- `/ipfs/:cidv1/txs/0/...` — IPLD subpath traversal (max 16 segments)

### Admin

`POST /admin/ingest` accepts a full verbosity-3 block or a stripped `{block, allTxids}` payload; `POST /admin/notify` arms the sync DO. Both require bearer auth in local development and production.

## Local Dev & Deploy

```bash
cd cf-worker
export ADMIN_TOKEN="$(openssl rand -hex 32)"
sed "s/^ADMIN_TOKEN=.*/ADMIN_TOKEN=$ADMIN_TOKEN/" .dev.vars.example > .dev.vars
bun run d1:migrate:local
wrangler dev --local --port 8788

bun run test
bun test tests/regtest-e2e.test.ts   # needs local bitcoind + wrangler state
bun scripts/backfill-local.ts --from-dir ../out/mainnet-1000 --from 948242 --count 100 --url http://127.0.0.1:8788

wrangler r2 bucket create dag-tacit-cars
wrangler secret put BITCOIN_RPC_URLS
wrangler secret put ADMIN_TOKEN
bun run d1:migrate:remote
bun scripts/push-to-cf.ts
wrangler deploy
```

### Raw witness migration

Apply D1 migration 0003 before ingesting new blocks. It preserves the current raw witness locator and allows one location per CID per height. Reindex existing CARs to recover older duplicate locations already overwritten by the previous schema.
