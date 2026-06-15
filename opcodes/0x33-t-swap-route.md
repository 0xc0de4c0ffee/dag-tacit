# 0x33 T_SWAP_ROUTE

> Opcode wire format from [SPEC.md §5.22](../tacit-spec/SPEC.md).
> See the [opcode index](./index.md) for all opcodes or [tacit.finance](https://tacit.finance) for the protocol.
> **STATUS: DRAFTED.** Full architectural rationale in `SPEC-SWAP-ROUTE-AMENDMENT.md`.

**Produces 1 receipt UTXO** (vout[1]) **per trader, plus 1 OP_RETURN** (vout[0]). No protocol fee outputs in V1 (self-broadcast only).

Inherits §5.20's outcome taxonomy route-atomically: **EXECUTE** applies all hops, **PASS-THROUGH** refunds the trader's input with every pool untouched. Per-hop reserve/delta fields are advisory quote context.

### Wire layout

| Offset | Size | Field | Type | Notes |
|---|---|---|---|---|
| 0 | 1 | opcode | u8 | `0x33` |
| 1 | 1 | n_hops | u8 | `2 ≤ n_hops ≤ 4` |
| 2 | 32 | trader_input_asset_id | bytes32 |  |
| 34 | 32 | trader_output_asset_id | bytes32 |  |
| 66 | 8 | min_out | u64 LE | slippage gate on final hop's output only |
| 74 | 4 | expiry_height | u32 LE | 0 = no expiry |
| 78 | 33 | trader_pubkey | bytes33 | compressed secp256k1 |

#### Per-hop block (67 bytes each, × n_hops)

| Offset | Size | Field | Type | Notes |
|---|---|---|---|---|
| 0 | 32 | pool_id | bytes32 |  |
| 32 | 1 | direction | u8 | 0 = asset_A input, 1 = asset_B input |
| 33 | 2 | fee_bps | u16 LE | pool's fee_bps at settlement |
| 35 | 8 | R_A_pre | u64 LE | advisory — quoted reserve A pre-hop |
| 43 | 8 | R_B_pre | u64 LE | advisory — quoted reserve B pre-hop |
| 51 | 8 | delta_a_net_mag | u64 LE | advisory (hop-0 input-side delta = delta_in_0 is kernel-pinned) |
| 59 | 8 | delta_b_net_mag | u64 LE | advisory |

#### Trader chain bindings

| Offset | Size | Field | Type | Notes |
|---|---|---|---|---|
| — | 32 | txid | bytes32 BE | input outpoint txid |
| — | 4 | vout | u32 LE | input outpoint vout |
| — | 33 | C_in_secp | bytes33 | Pedersen commitment at input outpoint |
| — | 33 | C_receipt_secp | bytes33 | quoted receipt commitment |
| — | 32 | r_receipt | bytes32 | receipt blinding scalar |

#### Closures

| Offset | Size | Field | Type | Notes |
|---|---|---|---|---|
| — | 2 | range_proof_len | u16 LE |  |
| — | VAR | range_proof | bytes | aggregated BP m=2 over (SENTINEL, C_receipt_secp) |
| — | 64 | kernel_sig | bytes64 | BIP-340 over kernel_msg |
| — | 64 | intent_sig | bytes64 | BIP-340 over route_msg under trader_pubkey |

### Bitcoin tx layout

| Index | Role |
|---|---|
| vin[0] | Envelope-bearing input (Taproot script-path) |
| vin[1] | Trader's tacit asset UTXO of `trader_input_asset_id`; signed SIGHASH_ALL |
| vout[0] | `OP_RETURN(SHA256(payload))` — 0 sat, 32-byte data |
| vout[1] | Trader's final receipt UTXO (DUST sats; asset is `trader_output_asset_id`) |
| vout[2..] | Optional settler-fee outputs (absent in V1) and settler change |

### Constraints

- `n_hops` ∈ [2, 4]; `trader_input_asset_id ≠ trader_output_asset_id`
- Asset chain continuous across hops; amount chain re-derived at actual reserves
- **EXECUTE:** all hops apply; terminal `delta_out_last ≥ min_out`
- **PASS-THROUGH:** no pool state change; input refunded at `vout[1]`
- `kernel_sig` verifies over `kernel_msg`; `intent_sig` verifies over `route_msg`
- Aggregated bulletproof m=2 over `(ZERO_SENTINEL, C_receipt_secp)` verifies

### Decode stub

```ts
function decodeTSwapRoutePayload(payload: Uint8Array): DecodedEnvelope {
  const v = new DataView(payload.buffer)
  let off = 1
  const n_hops = payload[off++]
  if (n_hops < 2 || n_hops > 4) return { ok: false, error: 'T_SWAP_ROUTE n_hops out of range' }
  const traderInputAssetId = payload.slice(off, off + 32); off += 32
  const traderOutputAssetId = payload.slice(off, off + 32); off += 32
  const minOut = v.getBigUint64(off, true); off += 8
  const expiryHeight = v.getUint32(off, true); off += 4
  const traderPubkey = payload.slice(off, off + 33); off += 33
  const hops: any[] = []
  for (let k = 0; k < n_hops; k++) {
    const poolId = payload.slice(off, off + 32); off += 32
    const direction = payload[off++]
    const feeBps = v.getUint16(off, true); off += 2
    const R_A_pre = v.getBigUint64(off, true); off += 8
    const R_B_pre = v.getBigUint64(off, true); off += 8
    const deltaANetMag = v.getBigUint64(off, true); off += 8
    const deltaBNetMag = v.getBigUint64(off, true); off += 8
    hops.push({ poolId, direction, feeBps, R_A_pre, R_B_pre, deltaANetMag, deltaBNetMag })
  }
  return {
    ok: true,
    opcode: 'T_SWAP_ROUTE',
    payload,
    fields: { n_hops, traderInputAssetId, traderOutputAssetId, minOut, expiryHeight, traderPubkey, hops },
  }
}
```

---
**Reference:** [SPEC.md §5.22](../tacit-spec/SPEC.md) — authoritative wire format definition.
**Index:** [All opcodes](./index.md)
