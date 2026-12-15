# Protocol Framing & Wire Decoders

> **Status: experimental / not finalized.** Decoder coverage is R&D; some shipped opcodes remain archival-only and upstream layouts may drift.

`dag-tacit/validator` ([`src/validator/`](../src/validator/index.ts)) separates structural decoding (`envelope.ts`, `wire.ts`) from consensus-adjacent evidence/rules (`bitcoin.ts`, `rules.ts`). Decoding an envelope never implies protocol acceptance.

## Envelope Framing

- **Archival discovery**: [`TacitEnvelopeScanner`](../src/validator/envelope.ts) checks every witness item of every input for `OP_FALSE OP_IF <push "TACIT"> <version> <payload> OP_ENDIF`, using the shared `txHasTacitEnvelopeStart()` / `hasTacitEnvelopeStart()` prefilter from `common/codec.ts`. Malformed magic-bearing items stay archived (`malformed`) and are never dropped.
- **Canonical SPEC §3.1 leaf**: `20 <pubkey> ac 00 63 05 "TACIT" 01 01 <payload> 68` — `OP_PUSHBYTES_32 <pubkey> OP_CHECKSIG OP_FALSE OP_IF <push "TACIT"> <push 0x01> <push payload> OP_ENDIF`. Canonical reveal witness has 3 items: `[signature, leaf-script, control-block]` (normally at `vin[0]`). Body `OP_0` pushes, >520-byte pushes, or trailing framing are noncanonical/malformed.

`scanner.scan(tx) → EnvelopeScan` returns `observations` (`vin`, `item`, `payload`, `opcodeByte`, `opcodeName`, `canonicalReveal`, `status`), `malformed` carriers, and `diagnostics`. `isIndexable(scan)` is true iff either observations or malformed carriers exist. `scanBlockEnvelopes(block)` returns `BlockScanReport` in Bitcoin order.

## `TacitProtocol`

Stateless facade beside `TacitValidator`:

| Member | Purpose |
|---|---|
| `scanTx(tx)` / `scanBlock(block)` | Envelope scans |
| `decode(payload, options?)` | `decodeTacitOperation()` dispatch |
| `projectBlock(archive)` | `projectTacitRecords()` in Bitcoin order |
| `describeOpcode(byte)` / `deriveAssetId(txidHex, vout)` | Opcode metadata / asset-ID derivation |
| `assetOutputWire(payload)` / `outputCandidates(payload)` / `tacitOutputCount(op, payload)` | Wire-derived output views |
| `candidateAssetAssociation(payload, txid?, vout)` | Conservative candidate asset association |

## Wire Decoders

`decodeTacitOperation(payload)` returns one `TacitOperation` or `null` for malformed/unknown input. Structural decoders validate framing and field bounds only; never signatures, proofs, ancestry, or accepted state.

- Issuance/transfer: `0x21` `decodeCetch`; `0x22`/`0x23` `decodeTransfer`; `0x24` `decodeMint`; `0x25` `decodeBurn`; `0x26`/`0x3c` `decodeAtomicTransfer`; `0x27` `parseTPetchWirePayload` (lossless decimal u64s); `0x28` `decodePmint`; `0x39` `decodeBoundTransfer`; `0x5b`/`0x5c` `decodePreauthBid`.
- AMM/farm: `0x2d` `decodeLpAddWire`; `0x2e` `decodeLpRemoveWire`; `0x2f` `decodeSwapBatchWire`; `0x31` `decodeProtocolFeeClaimWire`; `0x32` `decodeSwapVarWire`; `0x33` `decodeSwapRouteWire`; `0x34` `decodeFarmInitWire`; `0x35` `decodeLpBondWire`; `0x36` `decodeLpUnbond`; `0x3b` `decodeLpHarvestWire`; `0x3e` `decodeFarmRefundWire`.
- Cross-chain/legacy covered: `0x2b` `decodeBridgeBurn` (161 B) / `decodeDrop`; `0x2c` `decodeDclaim`; `0x37`/`0x3d` `decodeAtomicVariableTransfer`; `0x65` `decodeCrossoutMint`; `0x66` `decodeCbtcLock`; `0x67` `decodeCbtcRedeem`; `0x68` `decodeBtcCall`; `0x69` `decodeEthCall`.
- Bitcoin-native shielded pool: `0x6c` `decodeBtcShield`, `0x6d` `decodeBtcSpend`, `0x6e` `decodeBtcAggregate`. Follows upstream `btc-shielded-pool.js`: nonzero BN254 Fr leaves/nullifiers, valid compressed secp points for `pkEph`/boundary `cSecp`, bounded counts/flags, proof ≤4096 bytes, exact trailing length. Pool leaves are not transparent `assetOutputWire()` notes; `0x6d` optionally exposes a transparent `pool-exit` candidate.
- `T_SWAP_BATCH` (`0x2f`) layouts are selected explicitly via `{ swapBatchHasArbiter }` (default `false`); there is no auto-detection fallback.
- Archival-only shipped bytes (decode returns `null`): `0x29`/`0x2a`, `0x38`, `0x43`–`0x47`, `0x60`–`0x64`.

`extractAssetId` reads only documented single-asset prefixes (`0x39` after binding); multi-asset AMM/pool/farm fields return `null`. Parsed pool decoders have direct parity tests against pinned upstream parsers.

## Outputs & Projection

- `assetOutputWire(payload)` — exact `{ vout, commitment, encryptedAmount }` from decoded wire shape or `null`.
- `outputCandidates(payload)` — candidate `{ vout, role: 'asset-note' | 'pool-exit' }` positions from wire layout only.
- `tacitOutputCount(op, payload)` — consecutive leading asset-note count.
- `candidateAssetAssociation(payload, txid?, vout)` — conservative candidate asset field, vout-aware for AMM/farm; reasons explicitly say not protocol accepted.
- `projectTacitRecords(archive)` — Bitcoin-ordered `TacitDagRecord[]` with `frame`, opcode, canonicality, payload, decoded operation, and witness CID links.

Generated opcode catalog: [`docs/opcodes.md`](./opcodes.md) (`bun scripts/spec-catalog.ts --check`). Ethereum pool settlement/reflection/bridge messages are separate application domains and not Bitcoin DAG node types.
