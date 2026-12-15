# Status, Tasks & Coverage

> **Status: experimental / not finalized.** Evolving R&D implementation, not audited or production-ready.
>
> **Reviewed:** 2026-12-15 against `tacit-spec` `efd868210` (SPEC §3, worker, dapp layouts unchanged from `39a5fb552`; upstream delta is UI/server API work). `bun run check:submodule` enforces a clean, pinned submodule.

## Current Status

| Check | Result |
|---|---|
| `bun test tests/*.test.ts` | **371 pass / 0 fail** (22 files) |
| `bun run typecheck` + `typecheck:check` | **clean** |
| `bun scripts/build.ts` + `scripts/spec-catalog.ts --check` | **clean** / **68 opcode records** |
| `cf-worker` typecheck + worker tests | **clean** / **11 pass** |
| `helia-client` typecheck + tests | **clean** / **3 pass** |
| Regtest E2E (`regtest-e2e.test.ts`) | **6 pass** (local `bitcoind` + isolated Wrangler state) |
| Public signet live capture / CAR PoW | **pass** (verbosity-3 block 307547) |
| Live Worker deploy | **not run** |

### Boundaries

- **Indexer is non-validating**: archives any tx with an `OP_FALSE OP_IF <push "TACIT">` witness start; malformed/noncanonical/unknown carriers survive. No opcode/consensus interpretation in `src/indexer/`.
- **One current R&D interface**: no compatibility shims or layout auto-detection; ambiguous wire layouts require explicit options (`swapBatchHasArbiter`) and fail closed.
- **Shared strict source validation**: `validateStrictSourceTx/Block`/`validateRpcBlock` in `src/validator/bitcoin.ts`; capture, DB import, and Worker ingest call them.
- **Package-backed primitives**: `@ipld/car` CARv1 parsing/writing, `@ipld/dag-cbor` + `multiformats` IPLD/CID, `@noble/hashes`/`@noble/curves` crypto, Helia packages for adapter storage.
- **Slice decode boundary**: every archived tx has `Block.header`/`Tx.merkleProof` when strict-source captured; validator `verifyBlockCar` requires proofs. Shipped bytes `0x29/0x2A/0x38/0x43–0x47/0x60–0x64` remain archival-only.

## Open Tasks

### P1 — Protocol Coverage & Checks

- [ ] Decide strict wire decoders vs documented archival-only for `0x29`/`0x2A`, `0x38`, `0x43`–`0x47`, `0x60`–`0x64`. Add same-shape negative tests with any decoder.
- [ ] Extend generated spec-parity fixtures beyond hand-written vectors; shielded-pool `0x6C/0x6D/0x6E` already test field parity against pinned upstream parsers plus truncation/point/field negatives.

### P2 — Operations

- [ ] Deploy `cf-worker` live: create `dag-tacit-cars`, apply D1 migrations, set `BITCOIN_RPC_URLS`/`ADMIN_TOKEN`, push CARs/D1, smoke test.
- [ ] R2 orphan cleanup for `cars/<oldCid>.car` objects left by reorg rollback.
- [ ] Keep `tacit-spec` pinned/clean in release process and include experimental notice in release notes.

### Completed Simplifications

- Unified SQLite CLI schema to one `0000_init.sql`: no duplicate `witness_0/1/2` or `source_value/source_script`; witness stacks in `vin_witness_items`; `cap_amount`/`mint_limit` lossless `TEXT`; `value/prevout` prevout evidence.
- `tsconfig.check.json` typechecks `tests/` + `scripts/` in CI; `nodeWithValue()` narrows `CidMap`.
- CAR byte-range indexing tested against `@ipld/car`; tests load checked-in fixtures and use internally consistent synthetic blocks (no runtime downloads).

## Verification Snapshot

- **1,000-block raw check** (`verify-raw-consistency.ts out/mainnet-1000 --pow`): **0 errors**, blocks `948242..949241`, 4,443,324 raw txs scanned, 685 Tacit blocks, 258,597 Tacit txs, 259,282 IPLD blocks, 306,040,693 CAR bytes. Per block: RPC/source/PoW, `processBlock`, CAR decode/encode parity, `verifyBlockCar`, `inspectCar` manifest.
- **Root coverage** (`bun test --coverage tests/*.test.ts`): **69.15% funcs / 73.47% lines** across all included files, including upstream `tacit-spec` JS imported by parity/reveal tests; 371 tests, 7,638 assertions.
- Core source coverage: `validator/bitcoin.ts` 100/100, `indexer/nodes.ts` 100/100, `indexer/car.ts` 95.5/98.1, `validator/wire.ts` 97.2/99.7, `validator/index.ts` 97.8/99.2, `common/codec.ts` 95.7/91.9.
- Lower coverage: CLI scripts (~31–100%; lowest `db/car-export.ts`, `lib/infra.ts`, `blocks-import.ts`), `validator/rules.ts` (~93/90), `envelope.ts` (~90/97.6), `config.ts` `loadPinConfig`.

### Edges Not Covered Locally

- Live Worker/R2/D1 production quotas; `regtest-e2e.test.ts` requires local `bitcoind` + Wrangler.
- Helia online libp2p mode and non-fixture mainnet RPC fetch.
- CLI IPFS pin helpers and most `db/car-export` error branches.
- Root coverage excludes `cf-worker/` and `helia-client/` suites (run separately in CI).

## Design Guardrails

1. **Single source per concern**: capture predicate (`txHasTacitEnvelopeStart`), frame scan (`TacitEnvelopeScanner`), strict source validation (`validator/bitcoin.ts`), archive decode/encode (`validator/index.ts`), CAR writing/indexing (`indexer/car.ts`).
2. **No fallbacks/legacy branches**: replace behavior in place; ambiguous layouts require explicit caller options; schema version is data (`v: 1`).
3. **Contract tests**: positive fixture + truncation/trailing/point/length negatives at the implementation layer; typecheck tests/scripts; no fake evidence in fixtures.
4. **Fail closed**: CID digests, raw witness links, pool fields/points, Merkle/PoW, HTTP/RPC input validation reject malformed data. `/admin/ingest` is trusted-admin-only; stripped blocks assert omitted tx payloads.
5. **Acyclic layers**: `common` → shared only; `indexer` → no validator imports; `validator` → downward only. Worker/Helia adapters use the library, not alternate node builders.

### Known Edges

- D1 spend marks cover archived Tacit txs only; wallets need full Bitcoin UTXO state.
- An `OP_FALSE OP_IF "TACIT"` start is archived even if the frame is malformed; bare magic is not selected.
- Reorg rollback leaves immutable old CARs in R2.
- `verifyBlockCar()` requires `Tx.merkleProof`; semantic failures accumulate in `errors[]`, unreadable CARs throw.
- Use current upstream layouts (e.g. 217-byte `T_LP_UNBOND`), not stale test fixtures.
