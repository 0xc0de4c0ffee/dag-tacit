# IPLD Schema & CARv1 Archive Format

> **Status: experimental / not finalized.** Schema and CAR tooling are R&D and may change.

`dag-tacit/indexer` ([`src/indexer/`](../src/indexer/index.ts)) is standalone: it never imports `src/validator/`. It applies only the shared raw-witness envelope-start prefilter (`txHasTacitEnvelopeStart()` / `hasTacitEnvelopeStart()`) from `src/common/codec.ts` and archives every matching Tx.

Key terms **MUST**, **MUST NOT**, **SHOULD**, **MAY** follow BCP 14 when capitalized. References: [Tacit spec](../tacit-spec/SPEC.md), [opcodes](./opcodes.md), [config](../src/common/config.ts).

`VoutEntry.value` is public Bitcoin satoshis, not Tacit asset amount or guaranteed spendable value. Archived data is candidate evidence, not consensus validity or current UTXO status.

## Inclusion Rule

A transaction is archived when **any** witness item of **any** input has `OP_FALSE OP_IF` followed by a direct/PUSHDATA1/PUSHDATA2 push starting with `"TACIT"` (`00 63 ...`). Bare `"TACIT"` bytes outside that wrapper are rejected. Unknown/reserved opcodes, future versions, noncanonical bodies, malformed frames, and over-cap mints remain archived with complete witness stacks in Bitcoin input/witness order. Canonical SPEC §3.1 leaves use `vin[0]`; other carriers gain no consensus credit.

## Encoding (2-Level DAG)

- All structured blocks use canonical **DAG-CBOR** (`0x71`), CIDv1, SHA-256 (`0x12`, 32-byte digest); links use CBOR tag 42.
- Witness items `> 65536` bytes are raw (`0x55`) SHA-256 CIDv1 blocks within the same Block CAR, linked from `VinEntry.witness[]`; smaller items stay inline bytes.
- `Block.v = 1`, `RangeRoot.v = 1`; `Tx`, `VinEntry`, `VoutEntry`, `BlockIndex` omit `v`.
- Nullable fields (`Block.parent`, `Tx.fee`, `VinEntry.prevout`) MUST be present with `null` when absent; never zero placeholders. Unlisted fields MUST NOT be added.

```ipldsch
type BitcoinHeaderEvidence struct {
  previous bytes[32]
  merkle bytes[32]
  bits bytes[4]
  nonce Uint
  version Int
  nTx Uint
}

type Block struct {
  height Uint
  hash bytes[32]
  parent nullable &Block
  block Uint
  tx Uint
  time Uint
  txs [&Tx]
  v Uint
  header optional BitcoinHeaderEvidence
}

type Tx struct {
  fee nullable Uint
  index Uint
  locktime Uint
  txid bytes[32]
  version Int
  vin [VinEntry]
  vout [VoutEntry]
  wtxid optional bytes[32]
  size optional Uint
  weight optional Uint
  merkleProof optional [bytes[32]]
}

type VinPrevout struct {
  value Uint
  script Bytes
  height optional Uint
  generated optional bool
}

type VinEntry struct {
  prevout nullable VinPrevout
  sig Bytes
  sequence Uint
  txid bytes[32]
  vout Uint
  witness [Bytes | &RawWitness]
}

type RawWitness bytes

type VoutEntry {
  pubkey bytes
  value Uint
}
```

- `Block.txs` is ordered `Tx` CID links; `Block.block` is zero-based Tacit block index; `Block.header` carries RPC header evidence when supplied.
- `Tx.index` is `tx_index` when present, else the input array position. `Tx.merkleProof` is the internal-order sibling branch from `index` to `header.merkle`.
- `VinEntry`: `txid` (32 zero bytes for coinbase), `vout`, `sequence`, `sig` (`scriptSig.hex`, empty if absent), ordered `witness`, and verbosity-3 `prevout` or `null`.
- `VoutEntry`: `pubkey` = `scriptPubKey.hex` bytes, `value` = satoshis.

## Range Root & Block Index

```ipldsch
type RangeRoot struct {
  from Uint
  genesis Uint
  blocks Uint
  index &BlockIndex
  tx Uint
  to Uint
  v Uint
}
type BlockIndex {String:&Block}
```

- `genesis` defaults to `948242` mainnet, `333593` public signet, `0` other networks; `buildCarFile(blocks, { genesisHeight })` and `buildRangeRoot({ expectedGenesisHeight })` enforce it.
- `from`/`to` are min/max included `Block.height`; `blocks` is Tacit block count; `tx` is sum of `Block.tx`; `index` links `BlockIndex`.
- `BlockIndex` keys are canonical decimal strings `"0".."N-1"` equal to `Block.block`; no leading zeros.

## RPC → IPLD Mapping

| RPC (`getblock(hash, 3)`) | IPLD | Rule |
|---|---|---|
| `height`, `hash`, `time` | `Block.height/.hash/.time` | Display hex → bytes |
| `version`, `previousblockhash`, `merkleroot`, `bits`, `nonce`, `nTx` | `Block.header` | Required for validator evidence |
| `txid`, `hash`, `version`, `size`, `weight`, `locktime`, `fee` | `Tx.txid/.wtxid/.version/.size/.weight/.locktime/.fee` | BTC → sats via `btcToSatoshis()`; absent fee = `null` |
| full ordered txids | `Tx.index`, `Tx.merkleProof` | `buildMerkleBranch()` |
| `tx.hex` | reconstructed | `serializeBitcoinTx()`, no duplicate storage |
| `vin[].*` incl. `prevout` | `Tx.vin[]` | `witness[j]` inline ≤64 KiB or raw CIDv1 >64 KiB |
| `vout[].{value,scriptPubKey.hex}` | `Tx.vout[]` | `pubkey` bytes, sats `value` |

Amounts convert as `satoshis = max(0, floor(btc * 1e8 + 0.5))`; `btcToSatoshis()` rejects non-finite input. `VoutEntry.value` defaults absent values to `0`; `Tx.fee`/`VinEntry.prevout` use `null`.

## CARv1 Layout & Indexing

```text
[CARv1 header: {roots:[blockCid], version:1}]
[Block CID (0x71) | DAG-CBOR]        # root
[Tx CID (0x71)    | DAG-CBOR]        # Bitcoin transaction order
[Raw CID (0x55)   | raw bytes]       # only linked witness items >64 KiB
```

- Canonical builder order: Block, then Tx nodes in Bitcoin order, then raw witness leaves. Consumers resolve by CID links, not physical order.
- CAR parsing uses `@ipld/car` `CarBufferReader`/`CarReader`/`CarBufferWriter`; `indexCarEntries()` returns ordered `{ cid, offset, length }` payload slices, `indexCarOffsets()` rejects duplicate CIDs, and `walkRange()` requires contiguous canonical `BlockIndex` keys.
- `DagTacitWalker`: `fromCar`/`fromMap`, lazy decode cache, `getBlock`, `getTx`, `getTxAt`, `resolvePath`, `resolveWitnessItem`, `rehydrateTx`, `reconstructRawTx`, `walkChain`, `walkRange`, `verifyCid`.
- `DagTacitGenerator`: `fromBlock`, `buildBlock`, `buildBlockCar`, `buildManifest`, `getBlockByCid` (verifies requested CID digest).

## Boundary & Security

`processBlock()` is non-validating: it applies only inclusion filtering, builds nodes/links, and emits Merkle branches when `allBlockTxids` or a complete `block.tx` is supplied. Source/PoW/Merkle checks and CAR verification live in [`docs/validator.md`](./validator.md). CAR entries alone prove neither CID integrity, Bitcoin inclusion, nor Tacit validity; `serializeBitcoinTx()` reconstructs BIP-144 bytes (`0x00 0x01` marker/flag iff any witness non-empty).
