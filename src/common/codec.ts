import { CID } from 'multiformats/cid'
import { create as createMultihashDigest } from 'multiformats/hashes/digest'
import * as rawCodec from 'multiformats/codecs/raw'
import * as dagCbor from '@ipld/dag-cbor'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils'
import { equals as bytesEqual } from 'multiformats/bytes'
import {
  MAGIC,
  OP_IF,
  OP_PUSHDATA1,
  OP_PUSHDATA2,
  SHA256_CODE,
} from './config.ts'
import type { BitcoinTx, EncodedNode, EncodedNodeWithValue } from './types.ts'

// ============================================================================
// DAG-CBOR, Raw Leaf, Hex, & Satoshi Helpers
// ============================================================================

/** Narrow a CidMap lookup to an entry carrying its decoded node value. */
export function nodeWithValue(
  entry: EncodedNode | EncodedNodeWithValue | undefined,
  label = 'encoded node',
): EncodedNodeWithValue {
  if (!entry || !('node' in entry)) throw new Error(`Missing value-bearing ${label}`)
  return entry
}

/** Verify that `bytes` hashes to the SHA-256 multihash digest of a CIDv1. */
export function cidDigestMatches(cid: CID, bytes: Uint8Array): boolean {
  const parsed = CID.asCID(cid)
  if (!parsed || parsed.version !== 1 || parsed.multihash.code !== SHA256_CODE || parsed.multihash.digest.length !== 32) return false
  return bytesEqual(sha256(bytes), parsed.multihash.digest)
}

/** Encode a value to DAG-CBOR and compute its CID (v1, SHA-256) */
export function encodeNode(value: unknown): EncodedNode {
  const bytes = dagCbor.encode(value)
  const hash = sha256(bytes)
  const cid = CID.create(1, dagCbor.code, createMultihashDigest(SHA256_CODE, hash))
  return { cid, bytes }
}

/**
 * Encode a raw binary leaf (witness item, merkle hash, raw tx bytes) as
 * raw (0x55) + sha2-256 (0x12) CIDv1 — a 32-byte digest is always a 59-char
 * base32 CIDv1, safely under DNS subdomain limits.
 */
export function encodeRawLeaf(data: Uint8Array): { cid: CID; bytes: Uint8Array } {
  const bytes = rawCodec.encode(data)
  const hash = sha256(bytes)
  const cid = CID.create(1, rawCodec.code, createMultihashDigest(SHA256_CODE, hash))
  return { cid, bytes }
}

export { bytesToHex, hexToBytes }

/**
 * Convert Bitcoin RPC BTC values to satoshis:
 * satoshis = max(0, floor(btc * 1e8 + 0.5))
 */
export function btcToSatoshis(btc: number): number {
  if (!Number.isFinite(btc)) throw new RangeError('BTC value must be finite')
  const satoshis = Math.max(0, Math.floor(btc * 1e8 + 0.5))
  if (!Number.isSafeInteger(satoshis)) throw new RangeError('BTC value exceeds exact satoshi range')
  return satoshis
}

// ============================================================================
// Tacit Envelope-Start Prefilter (index-layer; no opcode/state interpretation)
// ============================================================================

/**
 * Protocol-level envelope start check: requires `OP_FALSE OP_IF` (`0x00 0x63`)
 * followed by a data push whose bytes begin with `TACIT` (`54 41 43 49 54`).
 * Matches valid, future-version, unknown-opcode, and malformed envelopes
 * (including mainnet #948829's 6-byte `TACIT\x01` push) while rejecting
 * unrelated witness data that merely contains the ASCII string "TACIT".
 */
export function hasTacitEnvelopeStart(bytes: Uint8Array): boolean {
  for (let i = 0; i + 8 <= bytes.length; i++) {
    if (bytes[i] !== 0x00 || bytes[i + 1] !== OP_IF) continue
    const pushOp = bytes[i + 2]
    let dataStart = -1
    if (pushOp >= MAGIC.length && pushOp <= 0x4b) {
      dataStart = i + 3
    } else if (pushOp === OP_PUSHDATA1 && i + 4 + MAGIC.length <= bytes.length && bytes[i + 3] >= MAGIC.length) {
      dataStart = i + 4
    } else if (pushOp === OP_PUSHDATA2 && i + 5 + MAGIC.length <= bytes.length && (bytes[i + 3] | (bytes[i + 4] << 8)) >= MAGIC.length) {
      dataStart = i + 5
    }
    if (dataStart < 0 || dataStart + MAGIC.length > bytes.length) continue
    let match = true
    for (let j = 0; j < MAGIC.length; j++) {
      if (bytes[dataStart + j] !== MAGIC[j]) { match = false; break }
    }
    if (match) return true
  }
  return false
}

/** Raw magic-byte search used only as a cheap prefilter. */
export function containsTacitMagic(bytes: Uint8Array): boolean {
  for (let i = 0; i + MAGIC.length <= bytes.length; i++) {
    let match = true
    for (let j = 0; j < MAGIC.length; j++) {
      if (bytes[i + j] !== MAGIC[j]) { match = false; break }
    }
    if (match) return true
  }
  return false
}

/** Case-insensitive hex scan for the magic bytes (prefilter only). */
export function witnessHasTacitMagicHex(hex: string): boolean {
  return typeof hex === 'string' && /5441434954/i.test(hex)
}

/**
 * Index policy: a tx is archived iff any input's witness item carries an
 * `OP_FALSE OP_IF <push "TACIT">` envelope start. Throws on invalid witness hex.
 */
export function txHasTacitEnvelopeStart(tx: BitcoinTx): boolean {
  for (let vin = 0; vin < (tx.vin?.length ?? 0); vin++) {
    const witness = tx.vin[vin]?.txinwitness ?? []
    for (let item = 0; item < witness.length; item++) {
      const witnessHex = witness[item]
      if (typeof witnessHex !== 'string' || !witnessHasTacitMagicHex(witnessHex)) continue
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(witnessHex)) throw new Error(`Invalid witness hex at vin ${vin} item ${item}`)
      if (hasTacitEnvelopeStart(hexToBytes(witnessHex))) return true
    }
  }
  return false
}

/**
 * Deterministically serialize a Bitcoin transaction (BIP-144 SegWit when any witness is non-empty)
 * from parsed `(version, vin, vout, witness, locktime)` so `Tx.raw` never needs duplicate storage.
 */
export function serializeBitcoinTx(tx: {
  version: number
  locktime: number
  vin: ReadonlyArray<{ txid: Uint8Array; vout: number; sig: Uint8Array; sequence: number; witness: ReadonlyArray<Uint8Array> }>
  vout: ReadonlyArray<{ value: number; pubkey: Uint8Array }>
}): Uint8Array {
  const out: number[] = []
  const writeBtcVarInt = (n: number): void => {
    if (n < 0xfd) out.push(n)
    else if (n <= 0xffff) out.push(0xfd, n & 0xff, (n >> 8) & 0xff)
    else if (n <= 0xffffffff) out.push(0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff)
    else throw new RangeError('Bitcoin varint too large')
  }
  const writeU32LE = (n: number): void => {
    out.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff)
  }
  const writeU64LE = (n: number): void => {
    let v = BigInt(n)
    for (let i = 0; i < 8; i++) {
      out.push(Number(v & 0xffn))
      v >>= 8n
    }
  }
  const hasWitness = tx.vin.some(v => v.witness.length > 0)
  writeU32LE(tx.version >>> 0)
  if (hasWitness) out.push(0x00, 0x01)
  writeBtcVarInt(tx.vin.length)
  for (const v of tx.vin) {
    // RPC/DAG stores txid in display (big-endian) order; wire format is little-endian
    for (let i = v.txid.length - 1; i >= 0; i--) out.push(v.txid[i])
    writeU32LE(v.vout >>> 0)
    writeBtcVarInt(v.sig.length)
    for (let i = 0; i < v.sig.length; i++) out.push(v.sig[i])
    writeU32LE(v.sequence >>> 0)
  }
  writeBtcVarInt(tx.vout.length)
  for (const o of tx.vout) {
    writeU64LE(o.value)
    writeBtcVarInt(o.pubkey.length)
    for (let i = 0; i < o.pubkey.length; i++) out.push(o.pubkey[i])
  }
  if (hasWitness) {
    for (const v of tx.vin) {
      writeBtcVarInt(v.witness.length)
      for (const item of v.witness) {
        writeBtcVarInt(item.length)
        for (let i = 0; i < item.length; i++) out.push(item[i])
      }
    }
  }
  writeU32LE(tx.locktime >>> 0)
  return new Uint8Array(out)
}

// ============================================================================
// Bitcoin Merkle Inclusion Proofs (SHA-256d, CVE-2012-2459 Protected)
// ============================================================================

/** Return a reversed copy of `bytes` (Bitcoin display/internal byte-order conversion). */
export function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[bytes.length - 1 - i]
  return out
}

/** Bitcoin SHA-256d digest. */
export function doubleSha256(bytes: Uint8Array): Uint8Array {
  return sha256(sha256(bytes))
}

/** Display-order hex for the Bitcoin double-SHA256 digest of `bytes`. */
export function hashDisplayHex(bytes: Uint8Array): string {
  return bytesToHex(reverseBytes(doubleSha256(bytes)))
}

const displayHash = (bytes: Uint8Array): string => bytesToHex(reverseBytes(bytes))

function hashPair(left: Uint8Array, right: Uint8Array): Uint8Array {
  return doubleSha256(concatBytes(left, right))
}

/** Build all levels of a Bitcoin Merkle tree from display-order txids in O(N) time. */
export function buildMerkleTree(txids: readonly string[]): Uint8Array[][] {
  if (!txids.length) {
    throw new Error('Cannot build Merkle tree from empty transaction list')
  }
  let level: Uint8Array[] = txids.map(txid => {
    const bytes = hexToBytes(txid)
    if (bytes.length !== 32) throw new Error(`Invalid 32-byte txid: ${txid}`)
    return reverseBytes(bytes)
  })
  const levels: Uint8Array[][] = [level]
  while (level.length > 1) {
    const next: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(hashPair(level[i], level[Math.min(i + 1, level.length - 1)]))
    }
    levels.push(next)
    level = next
  }
  return levels
}

/** Extract a Bitcoin Merkle inclusion branch for `index` from precomputed Merkle tree levels in O(log N). */
export function extractMerkleBranch(
  levels: readonly Uint8Array[][],
  index: number,
): { branch: Uint8Array[]; root: string } {
  const leafCount = levels[0]?.length ?? 0
  if (!Number.isSafeInteger(index) || index < 0 || index >= leafCount) {
    throw new Error(`Invalid txIndex ${index} for block with ${leafCount} transactions`)
  }
  const branch: Uint8Array[] = []
  let idx = index
  for (let d = 0; d < levels.length - 1; d++) {
    const level = levels[d]
    const siblingIdx = idx % 2 === 0 ? Math.min(idx + 1, level.length - 1) : idx - 1
    branch.push(level[siblingIdx])
    idx = idx >> 1
  }
  const top = levels[levels.length - 1]
  return { branch, root: top && top.length === 1 ? displayHash(top[0]) : '' }
}

/** Build a Bitcoin Merkle inclusion branch for `index` from display-order txids. */
export function buildMerkleBranch(txids: readonly string[], index: number): { branch: Uint8Array[]; root: string } {
  if (!Number.isSafeInteger(index) || index < 0 || index >= txids.length) {
    throw new Error(`Invalid txIndex ${index} for block with ${txids.length} transactions`)
  }
  return extractMerkleBranch(buildMerkleTree(txids), index)
}
