# dag-tacit Helia Client

> **Status: experimental / not finalized.** R&D persistence/parity adapter; APIs and storage behavior may change.

Offline-first Helia/IPLD adapter for the parent `dag-tacit` archive. It persists the canonical `Block → Tx[]` DAG-CBOR nodes and raw `0x55` witness leaves in `blockstore-fs` and re-exports CARv1 with `@helia/car`.

## Layout

- `src/config.ts` — network defaults (`mainnet`, `testnet`, `testnet4`, `signet`, `regtest`), store path, RPC URL, start height, block count.
- `src/client.ts` — `createOfflineHeliaClient()`: local raw/DAG-CBOR put/get, CAR import/export, stats, shutdown.
- `src/indexer.ts` — thin persistence adapter over `processBlock()` + `buildBlockCarFile()`: imports canonical CAR into Helia, reads root back with `@helia/dag-cbor`, verifies byte/CID parity.
- `src/index-mainnet.ts` — CLI over Bitcoin Core RPC (verbosity 3) or bundled fixtures.
- `tests/helia-client.test.ts` — offline startup, fixture parity, CAR import/export verification.

The package imports parent TypeScript sources directly (`../../src/...`) so tests run without a prior `dist/` build.

## Defaults & Usage

- Offline by default: `createHeliaLight()` with no routers/block brokers; filesystem stores opened directly. `--online`/`HELIA_NETWORK_ENABLED=1` starts full `helia`.
- Store root: `helia-client/.helia-store/<network>` (git-ignored); default count `100`; mainnet start `948242` (others `0`).

```bash
cd helia-client
bun install
bun run index:mainnet                         # bundled fixture run
bun run index:mainnet -- --rpc-url http://user:pass@127.0.0.1:8332 --from 948242 --count 100
bun run index:mainnet -- --network signet --rpc-url ... --store-dir .helia-store/signet
bun run typecheck && bun test tests/helia-client.test.ts
```

Per-block CARs are written under `.helia-store/<network>/cars/`. Notes:

- Root uses `multiformats@13`, Helia 7 uses `multiformats@14`; CID instances are compared via `.toString()` and bytes, letting each codec encode its native CID.
- CAR export uses Helia's default `SubgraphExporter` for non-DAG-PB roots; linked `Tx` and raw witness leaves are included.
- `TacitValidator.verifyBlockCar()` stays validator-side; this adapter archives and parity-checks only.
