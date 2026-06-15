# 0x32 T_SWAP_VAR

> Opcode wire format from [SPEC.md §5.20](../tacit-spec/SPEC.md).
> See the [opcode index](./index.md) for all opcodes or [tacit.finance](https://tacit.finance) for the protocol.

**Produces 1 confidential receipt UTXO** (`vout[1]`), **optional change UTXO** (`vout[2]`) if `C_change_or_sentinel` ≠ NO_CHANGE_SENTINEL, **optional tip** (`vout[3]`) if `tip_amount > 0`.

Settlement resolves to exactly one of **INVALID** (auth failure), **EXECUTE** (fill at actual reserves), or **PASS-THROUGH** (refund at receipt slot, pool unchanged).

### Wire layout

| Offset | Size | Field | Type | Notes |
|---|---|---|---|---|
| 0 | 1 | opcode | u8 | `0x32` |
| 1 | 32 | pool_id | bytes |  |
| 33 | 1 | direction | u8 | 0 = A→B, 1 = B→A |
| 34 | 8 | R_A_pre | u64 LE | advisory — trader's reserve view at quote time |
| 42 | 8 | R_B_pre | u64 LE | advisory — trader's reserve view at quote time |
| 50 | 8 | delta_in | u64 LE | chosen fill amount |
| 58 | 8 | delta_in_min | u64 LE | Y, lower bound of range |
| 66 | 8 | delta_in_max | u64 LE | X, upper bound of range |
| 74 | 8 | delta_out | u64 LE | advisory — quoted Δout; credited amount is validator-derived |
| 82 | 8 | min_out | u64 LE | slippage floor — trader's binding price consent |
| 90 | 8 | tip_amount | u64 LE | settler tip |
| 98 | 1 | tip_asset | u8 | 0 = asset_A, 1 = asset_B (must == input asset) |
| 99 | 4 | expiry_height | u32 LE |  |
| 103 | 33 | trader_pubkey | bytes33 | compressed secp256k1 |
| 136 | 33 | C_in_secp | bytes | trader's input UTXO commitment |
| 169 | 33 | C_change_or_sentinel | bytes | 33×0x00 = NO_CHANGE_SENTINEL |
| 202 | 33 | C_receipt_secp | bytes | quoted receipt commitment (bulletproof slot-1 subject) |
| 235 | 32 | r_receipt | bytes | scalar mod n_secp, BE — validator derives canonical receipt |
| 267 | 2 | range_proof_len | u16 LE |  |
| 269 | N | range_proof | bytes | bulletproof m=2 |
| — | 64 | kernel_sig | bytes64 | BIP-340 over kernel_msg |
| — | 64 | intent_sig | bytes64 | BIP-340 over intent_msg |

Total: ~950–1000 bytes.

### Constraints

**Stage A — authentication (any failure ⇒ INVALID):**
- `vout[0]` is OP_RETURN(SHA256(payload))
- `r_receipt < n_secp`
- `C_in_secp` byte-equals `vin[1]`'s parent commitment
- `intent_sig` verifies under `trader_pubkey`
- `kernel_sig` verifies under `(C_change − C_in + delta_in_total·H).x_only()`
- aggregated bulletproof m=2 over `(C_change_or_sentinel, C_receipt_secp)`

**Stage B — executability (any failure ⇒ PASS-THROUGH):**
- pool registered; `direction ∈ {0, 1}`; input asset matches direction
- `delta_in > 0`, `delta_in_min ≤ delta_in ≤ delta_in_max`
- `confirm_height < expiry_height`
- `delta_out_actual = curve(actual reserves)` with post-reserves u64-representable and > 0
- `delta_out_actual ≥ max(1, min_out)`

**Outcome application:**
- **EXECUTE:** advance pool reserves; credit receipt at `vout[1]` (output asset, `delta_out_actual`); credit change if non-sentinel; optional tip at `vout[3]`
- **PASS-THROUGH:** pool unchanged; credit receipt at `vout[1]` (input asset refund, `delta_in + tip_amount`)
- Both: `vin[1]` consumed

### TypeScript

```typescript
export interface T_SWAP_VAR {
  opcode: "T_SWAP_VAR";
  payload: Uint8Array;
  poolId: string;
  direction: number;
  RAPre: bigint;       // advisory
  RBPre: bigint;       // advisory
  deltaIn: bigint;
  deltaInMin: bigint;
  deltaInMax: bigint;
  deltaOut: bigint;    // advisory
  minOut: bigint;
  tipAmount: bigint;
  tipAsset: number;
  expiryHeight: number;
  traderPubkey: Uint8Array;
  CInSecp: Uint8Array;
  CChangeOrSentinel: Uint8Array;
  CReceiptSecp: Uint8Array;
  rReceipt: Uint8Array;
  rangeProofLen: number;
  rangeProof: Uint8Array;
  kernelSig: Uint8Array;
  intentSig: Uint8Array;
}
```

---
**Reference:** [SPEC.md §5.20](../tacit-spec/SPEC.md) — authoritative wire format definition.
**Index:** [All opcodes](./index.md)
