# dag-tacit

> **Status: experimental / not finalized.** Research R&D implementation; schema, APIs, opcode coverage, and deployment details may change. Not audited, production-ready, or a consensus authority. Verify against Bitcoin and [`tacit-spec/SPEC.md`](./tacit-spec/SPEC.md) before value-bearing use.

Deterministic IPLD DAG-CBOR (`Block → Tx[]`) and CARv1 archive generator, lazy walker, protocol decoder, and downstream validator for [Tacit](https://github.com/z0r0z/tacit) transactions on Bitcoin.

The indexer archives **every** transaction with an `OP_FALSE OP_IF <push "TACIT">` envelope start in any witness item. Malformed, noncanonical, future-version, unknown, or over-cap carriers are preserved verbatim. Consensus rules, BIP-144 checks, Merkle/PoW verification, and pool preflight live only in the validator layer.

## Architecture

Three acyclic layers (`common → indexer → validator`), 14 zero-I/O modules under `src/`:

| Entry point | Responsibility | Main exports |
|---|---|---|
| `dag-tacit/common` | Shared config/types, DAG-CBOR/raw, hex/BTC, BIP-144, envelope-start, Merkle helpers | `txHasTacitEnvelopeStart`, `encodeNode`, `serializeBitcoinTx`, `cidDigestMatches` |
| `dag-tacit/indexer` | Standalone `Block → Tx[]` node builder, CARv1 serializer/indexer, lazy walker | `DagTacitGenerator`, `DagTacitWalker`, `buildBlockCarFile`, `indexCarOffsets` |
| `dag-tacit/validator` | Envelope/wire decoding, Bitcoin/CAR evidence verification, acceptance rules, pool preflight | `TacitEnvelopeScanner`, `TacitProtocol`, `TacitValidator`, `decodeTacitOperation` |
| `dag-tacit` | Curated root barrel | All public helpers |

Envelope-start logic is single-sourced in `src/common/codec.ts`; `src/indexer/` never imports `src/validator/`. CARv1 framing uses `@ipld/car`; IPLD uses `@ipld/dag-cbor` and `multiformats`; hashing uses `@noble/hashes` and `@noble/curves`.

## Usage

```ts
import { DagTacitGenerator, DagTacitWalker, indexCarOffsets } from 'dag-tacit/indexer'
import { TacitProtocol, TacitValidator } from 'dag-tacit/validator'

const built = new DagTacitGenerator().fromBlock(
  bitcoinBlock, prevBlockCid, tacitBlockIndex,
  bitcoinBlock.tx?.map(tx => tx.txid),
)
if (built) {
  const walker = DagTacitWalker.fromCar(built.carBytes)
  const rawTx = walker.reconstructRawTx(walker.getTxAt(undefined, 0))
  const script = walker.resolvePath('/txs/0/vin/0/witness/1')
  const offsets = indexCarOffsets(built.carBytes)
}

const protocol = new TacitProtocol()
const scan = protocol.scanTx(bitcoinTx)
const operation = protocol.decode(payloadBytes)

const validator = new TacitValidator()
const check = validator.verifyBlockCar(built!.carBytes, { verifyPow: true, network: 'mainnet' })
const { evidence, manifest } = await validator.inspectCar(built!.carBytes)
const view = validator.inspectPayload(payloadBytes)
```

## Mainnet Examples

Block CIDs are deterministic roots of per-block CARv1 archives (`Block → Tx[]`, parent linked to the previous Tacit block):

| Example | Height | Notes | Block CIDv1 |
|---|---:|---|---|
| 1st block in Tacit benchmark range | `948242` | Tacit genesis, 2 Tacit txs | `bafyreihjjvxowzl3rquxavmpesughwtrguwvlmje7x7wa74fqfd6jlqcpm` |
| 100th Bitcoin block in range | `948341` | 2 Tacit txs | `bafyreiclu5lhxv6utpqdtznb6zesb7wiglc3jp4bpm3mjhaqb2juyn3uwe` |
| 100th Tacit-bearing block | `948506` | Tacit block index 99 | `bafyreigznckh5mlxokbls6fe6nrqpergafmbdvdwwglud7dxtdzhrgmtfm` |

Benchmark over blocks `948242..949241` (1,000 raw mainnet blocks, `bun run verify:raw -- --pow`): **685** Tacit blocks, **258,597** Tacit txs, **259,282** IPLD blocks, **306,040,693** CAR bytes, **0** consistency errors. `serializeBitcoinTx()` and Merkle proofs matched all 258,597 archived txs.

## Networks & CLI

Network RPC/start-height defaults come from [`.env.example`](./.env.example). RPC runs verify `getblockchaininfo`; use `--rpc-url` / `--out` overrides. Mainnet starts at `948242`; public signet at `333593`; shielded pool starts at `969026` on mainnet.

```bash
bun run fetch --mainnet --car --from 948242 --to 948250  # verbosity-3 capture + CARs
bun run car:range --mainnet                              # per-block, range, daily CARs
bun run db:car-import <file.car> && bun run db:car-export # SQLite ↔ CAR roundtrip
bun run db:import --from 948242 --to 948250              # SQLite UTXO/index import
bun scripts/spec-catalog.ts --check                      # verify opcode catalog
bun scripts/build.ts                                     # emit dist/
```

## Verification

```bash
bun test tests/*.test.ts                 # 371 tests, 22 files
bun test --coverage tests/*.test.ts      # coverage (82.15% funcs / 84.32% lines)
bun run check:submodule                  # tacit-spec clean + pinned at gitlink
bun run typecheck && bun run typecheck:check
bun scripts/blocks/verify-raw-consistency.ts out/mainnet-1000 --pow
(cd cf-worker && bun run typecheck && bun test tests/worker.test.ts)
(cd helia-client && bun run typecheck && bun test tests/helia-client.test.ts)
```

See [`docs/tasks.md`](./docs/tasks.md) for coverage edges and remaining tasks.

## Docs

[Indexer schema](./docs/indexer.md) · [Protocol decoders](./docs/protocol.md) · [Opcodes](./docs/opcodes.md) · [Validator](./docs/validator.md) · [Tasks](./docs/tasks.md) · [CF Worker](./cf-worker/README.md) · [Helia client](./helia-client/README.md) · [Upstream spec](./tacit-spec/SPEC.md)

## Repository Layout

```text
src/            14 zero-I/O modules (common, indexer, validator)
scripts/        block/db pipelines, verification, build, spec catalog, testnet helpers
cf-worker/      Cloudflare Worker API: R2 CARs, D1 index, DO sync, explorer UI
helia-client/   Offline-first Helia persistence/parity adapter
drizzle/        Current SQLite CLI migration (0000_init.sql)
docs/           Schema, protocol, opcodes, validator, task/coverage docs
tests/          22 Bun test files; cached verbosity-2 fixtures + strict mainnet fixture
tacit-spec/     Git submodule (pinned; keep clean)
```
