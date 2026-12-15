# Cloudflare Worker Architecture & Pricing Notes

> **Status: experimental / not finalized.** R&D sizing notes, not audited production guidance.

## Measured Footprint (`948242..949241`, 1,000 blocks)

| Metric | Measurement | Notes |
|---|---|---|
| Tacit-bearing blocks / txs | 685 blocks / 258,597 txs | 315 blocks skipped for CAR/R2 |
| Peak block | 3,937 txs (`#948580`), 4.37 MB CAR | O(N) `buildMerkleTree()` avoids per-tx rebuild |
| Total CAR archive | 306,040,693 B (291.86 MiB; ~446.8 KiB/Tacit block) | One immutable R2 PUT per Tacit block |
| D1 batch shape | ~5–8 statements/block via `json_each(?)` (≤512 KB chunks) | `meta_stats` keeps list/health reads at 1 row |
| Worker DAG CPU | ~30–180 ms/block (up to ~300 ms dense blocks) | Paid CPU limit recommended for mint storms |

D1 charges `rows_written` / `rows_read`, not statement count; batching reduces round-trips/subrequests, while `meta_stats` replaces full-table `COUNT(*)` scans. R2 CAR storage plus `(car_offset, car_len)` slices enables ~2 KB range reads for `/v1/tx`, `/hex`, and paginated block txs.

## Free vs Paid Headroom

| Resource | Free tier | Paid plan | Mainnet note |
|---|---|---|---|
| Workers requests | 100k/day | 10M/mo included | Edge cache serves repeat `/v1` and `/ipfs` reads |
| Workers CPU | 10 ms/request | 30s default (configurable) | Paid needed for dense block parsing |
| Workers memory | 128 MB | 128 MB | Prefetch/strip keeps ingest under ~40 MB |
| Durable Objects (SQLite) | 100k req/day, 1 GB | 1M req/mo, 10 GB | ~8.6k wakes/mo at tip |
| R2 | 10 GB/mo, 1M Class A, 10M Class B, $0 egress | $0.015/GB overage, $0 egress | 1000-block sample < 300 MB |
| D1 SQLite | 5 GB, 5M reads/day, 100k writes/day | included + low overage | `vouts` grows with chain; paid recommended |
| Rate limiting | included per-colo | included | 120 req/60s/IP (`API_LIMITER`) |

## Sync & Caching Design

- `SyncCoordinator` SQLite DO owns the single-writer alarm loop: reorg check (`REORG_WINDOW=6`) → `indexNextBlock()`. Alarm delay is 15s while catching up, 5m at tip. Cron `*/15 * * * *` is watchdog only; `POST /admin/notify` supports `-blocknotify`.
- Workers Caching (`"cache": {"enabled": true}`) honors `Cache-Control`/`Vary: Accept` natively. Immutable CAR/raw/hex/proof responses use `public, max-age=31536000, immutable`; `/v1/block/*` and `/v1/blocks` use 30s SWR.
- Bulk seed with `scripts/backfill-local.ts` (verbosity-2 pre-scan → verbosity-3 only for Tacit blocks, preserving `tx_index`/`allTxids`) or `scripts/push-to-cf.ts`.
