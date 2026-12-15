# Agent Guidelines for dag-tacit

**dag-tacit** archives Tacit-bearing Bitcoin transactions as a deterministic 2-level IPLD DAG-CBOR (`Block → Tx[]`) CARv1 archive, with a Cloudflare Worker explorer (`cf-worker/`) and offline Helia adapter (`helia-client/`).

- **Runtime**: TypeScript on Bun. Node/npm packages: `@ipld/car`, `@ipld/dag-cbor`, `multiformats`, `@noble/hashes`, `@noble/curves`, `drizzle-orm`.
- **Schema/codecs**: DAG-CBOR `0x71` + `sha2-256` `0x12`; raw `0x55` + `sha2-256` only for witness items `> 64 KiB` (`LARGE_WITNESS_LINK_BYTES = 65536`).
- **Network starts**: mainnet `948242`; public signet `333593`; shielded pool `969026` mainnet.

## Directory Map

```text
src/                 Zero-I/O library (14 modules; strict common → indexer → validator)
  index.ts           Root public API
  common/            config, types, codec (DAG-CBOR/raw, hex/BTC, BIP-144, Merkle, envelope-start)
  indexer/           nodes.ts, car.ts, walker.ts, generator barrel (never imports validator/)
  validator/         index.ts (facades/archive), envelope.ts, wire.ts, bitcoin.ts, rules.ts
scripts/             blocks/, db/, testnet/, lib/infra.ts, build.ts, spec-catalog.ts, check-submodule.ts
cf-worker/           Cloudflare Worker API, R2 CAR store, D1 index, SyncCoordinator DO, explorer UI
helia-client/        Offline-first Helia persistence/parity adapter
drizzle/             Single current SQLite CLI migration (0000_init.sql) + _journal.json
docs/                indexer.md, protocol.md, opcodes.md (generated), validator.md, tasks.md
tests/               22 Bun test files + cached verbosity-2 fixtures + strict mainnet fixture
tacit-spec/          Git submodule; never edit or leave dirty
```

## Architecture Rules

1. **Exact archive policy**: archive iff any input witness item starts with `OP_FALSE OP_IF <push "TACIT">` — use shared `txHasTacitEnvelopeStart()` / `hasTacitEnvelopeStart()` only. Preserve malformed/noncanonical/unknown/future carriers verbatim. Never parse opcodes or state in `src/common/` or `src/indexer/`.
2. **Strict source evidence**: archival CAR builders require verbosity-3 `vin[].prevout` data; missing data fails closed. Verbosity 2 is only a pre-scan before upgrading to verbosity 3. Shared strict checks live in `src/validator/bitcoin.ts`.
3. **DAG schema**:
   - `Block.v = 1`, `RangeRoot.v = 1`; `Tx`, `VinEntry`, `VoutEntry`, `BlockIndex` omit `v`.
   - Inline `Block.header`, `Tx.vin`, `Tx.vout`, `Tx.merkleProof`.
   - No `Tx.raw` duplication (reconstruct with `serializeBitcoinTx()`); no `carriers`/`frame`/`opcode`/`valid`/`checksum` DAG fields; absent `Tx.fee` and `VinEntry.prevout` are `null`, never zero placeholders.
   - Witness items >64 KiB link as raw CIDv1; no zero identity CIDs.
4. **Package-backed primitives**: use official `@ipld/car`, `@ipld/dag-cbor`, `multiformats`, `@noble/hashes`, `@noble/curves`, and Helia packages; do not hand-roll CAR/CID/hash framing.
5. **One current surface**: no compatibility shims, legacy/alternate interfaces, or heuristic layout fallbacks. Ambiguous layouts require explicit caller options (e.g. `swapBatchHasArbiter`) and fail closed without them.
6. **Adapters use the library**: `cf-worker` and `helia-client` call canonical `src/indexer` / `src/validator` exports; cf-worker FAILS CLOSED on missing/invalid CIDs/prevouts and declares all direct imports in its `package.json`.

## Commands

```bash
bun test tests/*.test.ts                               # root suite (22 files)
bun test cf-worker/tests/worker.test.ts                # worker integration
bun test helia-client/tests/helia-client.test.ts
bun run check:submodule                                # tacit-spec clean and pinned
bun run typecheck && bun run typecheck:check
bun scripts/build.ts
bun scripts/spec-catalog.ts --check
bun scripts/blocks/verify-raw-consistency.ts out/mainnet-1000 --pow
bun run fetch --mainnet --car --from 948242 --to 948250
bun run db:car-import <file.car> && bun run db:car-export
```

## Conventions & Maintenance

- Use `.ts` extensions in source imports; explicit return types on exported functions; prefer `interface`; avoid `any`.
- Never commit generated/local outputs: `out/`, `dist/`, `archive/`, `node_modules/`, `.wrangler/`, `.helia-store/`, `.env`, `.dev.vars`, SQLite/CAR/log files, drizzle snapshots.
- Use `verbosity 2` / `verbosity 3` wording, never `v2`/`v3` RPC shorthand.
- Upstream sync: `git submodule update --remote tacit-spec` (or update to `origin/main`), verify `SPEC.md`/§3.9 changes, update `src/validator/wire.ts`, run `bun scripts/spec-catalog.ts`, root + worker + Helia tests, and `bun run check:submodule`.
- Schema changes: update `src/common/types.ts`, `src/indexer/nodes.ts`, `car.ts`, `walker.ts`, `docs/indexer.md`, and related tests.
