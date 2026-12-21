# Validation & Pool Preflight

> **Status: experimental / not finalized.** Advisory R&D checks; not audited, not Bitcoin consensus, and not a substitute for the upstream spec.

`dag-tacit/validator` creates optional downstream, "don't trust, verify" evidence. Nothing here filters or mutates the indexer archive; failed validation remains a candidate in the CAR.

## `TacitValidator`

Facade in [`src/validator/index.ts`](../src/validator/index.ts) with injectable `TacitEnvelopeScanner`. Exposes readonly module helpers (`parseHeader`, `headerLinksToPrevious`, `verifyMerkleBranch`, `verifyRpcTransaction`, `traceBitcoinInclusion`, `checkCommitReveal`, `classifyOpcode`, `checkBn254Closure`, `extractOutputCandidates`, `resolveAssetAssociation`, `linkTransparentNotes`, `preflightPoolSpend`, `preflightShieldHistory`, `selectPoolCarriers`, `inspectPayload`) plus `verifyBlockCar`, `verifyCarChain`, `scanBlock`, and `inspectCar`.

### `verifyBlockCar(carBytes, options?)`

| Option | Default | Effect |
|---|---|---|
| `trustedWtxids` | omitted | Map of lowercase display txids to independently trusted wtxids for this block. Missing entries and mismatches fail verification. |
| `verifyHeaderHash` | `true` | `serializeBlockHeader()` + double-SHA256 equals `Block.hash` (safe for non-mainnet encodings) |
| `verifyPow` | `false` | Compact bits target within network limit and header hash meets target |
| `network` | `'mainnet'` | PoW limit lookup |

Checks root/Tx/raw-witness CIDv1 digests, `v === 1`, inline header presence, `Block.tx === txs.length`, strictly increasing `tx.index`, BIP-144 `txid`/`wtxid` parity via `serializeBitcoinTx()`, and every `Tx.merkleProof` against `header.merkle` (missing proofs fail). Semantic failures accumulate in `errors`; unreadable CARs, malformed links and CID digest mismatches throw.

Bitcoin txid proofs exclude witness data. By default, an embedded wtxid checks internal consistency only. To authenticate archived witnesses, supply `trustedWtxids` from an independently validated block. The CAR alone cannot establish Bitcoin witness inclusion or active-chain membership.

### `inspectCar`, `verifyCarChain`, `inspectPayload`

- `inspectCar(carBytes)` → `{ archive, records, evidence, manifest }`: `manifest` from `buildBlockManifest()`; `evidence` (`EdgeEvidenceSummary`) separates present evidence (raw bytes, fee, proofs, prevouts, header) from unknown; `records` from `projectTacitRecords()`.
- `verifyCarChain(carBytesList, { requireRooted? })` checks parent CIDs, increasing heights/tacit indexes, required headers, consecutive header previous links, and a required Merkle proof for every archived transaction; `requireRooted` requires block index `0` and null parent.
- `scanBlock(block)` → `BlockScanReport`; `inspectPayload(payload)` → combined `OpcodeView` descriptor/acceptance/operation/outputs without throwing or validating state.

## Archive Decode / Re-encode

- `decodeArchiveCar(carBytes, limits?)` enforces CIDv1/digest/canonical DAG-CBOR, unique entries, exact reachability, raw witness leaves (`>64 KiB`), schema fields, and bit lengths.
- `encodeArchiveCar(block)` re-encodes decoded nodes and requires every root/linked CID to match exactly; incomplete witness archives throw.
- Limits: `{ maxBytes, maxEntries, maxLinks }`. `signedVersion()` validates signed int32 fields.

## Bitcoin Evidence (`bitcoin.ts`)

| Function | Check |
|---|---|
| `parseBitcoinHeader` / `headerLinksToPrevious` | 80-byte header parse, target/PoW boolean, previous-link comparison |
| `compactBitsTarget` / `powLimitForNetwork` | Invalid/overflow/limit checks; mainnet/signet/regtest limits |
| `serializeBlockHeader` / `parseRawBitcoinBlock` | Canonical header bytes; strict raw block/transaction/witness/merkle parser |
| `computeMerkleRootFromBranch` / `expectedMerkleDepth` / `verifyMerkleBranch` | Merkle branch verification with exact depth/`nTx` guards (CVE-2012-2459 class) |
| `sourceInteger` / `sourceHex` / `validateStrictSourceTx` / `captureRpcTx` | Shared strict-source predicates; verbosity-3 prevouts; `tx.hex` BIP-144 parity |
| `validateRpcBlock` / `verifyBlockHeaderPow` | RPC identity/header tuple; header hash, target, PoW and difficulty floor |
| `verifyRpcTransactionFields` | RPC `txid`/`wtxid`/`size`/`weight` vs raw bytes |
| `bitcoinInclusionTrace` | Bounded checkpoint-anchored block/tx inclusion trace |
| `checkTacitCommitReveal` | SPEC §3.1 NUMS single-leaf P2TR commit/reveal check |

Merkle tree construction (`buildMerkleTree`, `extractMerkleBranch`, `buildMerkleBranch`) lives in `common/codec.ts`.

## Acceptance & Pool Rules (`rules.ts`)

- `classifyOpcodeAcceptance(op)` → archival class (`unknown/free` | `reserved` | `assigned-but-unchecked`) and state (`unsupported` | `pending` | `checked-by-external-consensus`).
- `bn254ClosureDecision(...)` — governance closure set: new-value `0x29`/`0x2d`/`0x6c`; affected `0x29`/`0x2a`/`0x2d`/`0x2e`/`0x2f`/`0x60`/`0x62`–`0x65`/`0x6c`–`0x6e`.
- `linkTransparentNoteCandidates(txs)` — candidate spend graph with `pending`/`contradiction` issues; never grants credit.
- `captured()`, `decoded()`, `assessExternal(required, evidence, classification)` — provenance outcomes: `captured`, `decoded`, `pending-external`, `reported-invalid`, `archivally-unsupported`, `externally-reported`.
- `selectPoolCarrierRecords(records)` — pool carrier disposition order (shield/spend/aggregate/suppressed/invalid/noncanonical).
- `preflightShieldHistory(rootTxid, rootVout, source)` — negative-only ancestry check: bars bridge/cross-out ancestors, post-`978512` mainnet AMM/farm ancestors, and swap outputs outside vout `1`/`2`; never proves validity.
- `preflightBtcPoolSpend(spend, ctx)` — checks authorized context/height/root, anchor window (`H-144..H-1`), 36-byte bind outpoint (reversed txid byte order), duplicate/prior nullifiers, exit/want claims and scripts, tree capacity `2^32`, and `cryptoAvailable`; returns `proposed` delta or `pending`/`rejected`. Boundary proofs/kernel signatures are not verified here.

Pool wire decoders (`decodeBtcShield`/`decodeBtcSpend`/`decodeBtcAggregate`) live in `validator/wire.ts`; structural vs acceptance layers remain separate.
