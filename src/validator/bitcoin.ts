import { sha256 } from '@noble/hashes/sha2'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils'
import { equals as equalBytes } from 'multiformats/bytes'
import { secp256k1 } from '@noble/curves/secp256k1'
import { bytesToHex, hexToBytes, btcToSatoshis, doubleSha256, hashDisplayHex, reverseBytes, serializeBitcoinTx } from '../common/codec.ts'
import { canonicalRevealAtInput } from './envelope.ts'
import { txHasTacitEnvelopeStart } from '../common/codec.ts'
import { MAGIC } from '../common/config.ts'
import type { BitcoinBlock, BitcoinNetwork, BitcoinTx } from '../common/types.ts'

// Merkle branch construction stays in common/codec.ts; proof verification is
// validator-grade evidence checking and is implemented below.
export {
  buildMerkleTree,
  extractMerkleBranch,
  buildMerkleBranch,
} from '../common/codec.ts'

// ============================================================================
// Shared Binary / Hashing Helpers
// ============================================================================

const displayHash = (bytes: Uint8Array): string => bytesToHex(reverseBytes(bytes))

function hashPair(left: Uint8Array, right: Uint8Array): Uint8Array {
  return doubleSha256(concatBytes(left, right))
}

function compactSize(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error('Invalid Bitcoin compact size')
  if (n < 0xfd) return Uint8Array.of(n)
  const width = n <= 0xffff ? 2 : 4
  const bytes = new Uint8Array(width + 1)
  bytes[0] = width === 2 ? 0xfd : 0xfe
  const view = new DataView(bytes.buffer)
  if (width === 2) view.setUint16(1, n, true)
  else view.setUint32(1, n, true)
  return bytes
}

// ============================================================================
// Bitcoin proof-of-work limits & minimum-difficulty floor
// ============================================================================

/** Consensus maximum target (lowest difficulty) per network. */
export const MAINNET_POW_LIMIT = 0x00000000ffff0000000000000000000000000000000000000000000000000000n
export const SIGNET_POW_LIMIT = 0x00000377ae000000000000000000000000000000000000000000000000000000n
export const REGTEST_POW_LIMIT = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn

/** Mainnet `nBits` at Tacit genesis block #948242 — reference for the default minimum-difficulty floor. */
export const MAINNET_GENESIS_BITS = 0x17021ff0

/** Minimum difficulty floor = referenceDifficulty / 3, i.e. `target <= referenceTarget * 3`. */
export const DEFAULT_MAX_TARGET_MULTIPLIER = 3

/** Consensus PoW limit per network label used by this repo. */
export function powLimitForNetwork(network: BitcoinNetwork): bigint {
  if (network === 'signet') return SIGNET_POW_LIMIT
  return network === 'regtest' ? REGTEST_POW_LIMIT : MAINNET_POW_LIMIT
}

function displayedHashHex(value: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new Error('Expected a 32-byte displayed Bitcoin hash')
  return value.toLowerCase()
}

// ============================================================================
// Isolated Bitcoin Header Verification
// ============================================================================

export interface ParsedBitcoinHeader {
  version: number
  previousHash: string
  merkleRoot: string
  timestamp: number
  bits: number
  nonce: number
  hash: string
  target: bigint
  meetsPowTarget: boolean
}

/** Checks one isolated header, not difficulty retargeting or header-chain validity. */
export function parseBitcoinHeader(header: Uint8Array, powLimit = MAINNET_POW_LIMIT): ParsedBitcoinHeader {
  if (!(header instanceof Uint8Array) || header.length !== 80) throw new Error('Bitcoin header must be 80 bytes')
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const bits = view.getUint32(72, true)
  const target = compactBitsTarget(bits, powLimit)
  const hash = hashDisplayHex(header)
  return {
    version: view.getInt32(0, true),
    previousHash: displayHash(header.subarray(4, 36)),
    merkleRoot: displayHash(header.subarray(36, 68)),
    timestamp: view.getUint32(68, true),
    bits,
    nonce: view.getUint32(76, true),
    hash,
    target,
    meetsPowTarget: BigInt(`0x${hash}`) <= target,
  }
}

/** Compare the header's previous-hash field with a displayed (big-endian) hash. */
export function headerLinksToPrevious(header: Uint8Array, previousHash: string): boolean {
  return parseBitcoinHeader(header).previousHash === displayedHashHex(previousHash)
}

// ============================================================================
// Raw Bitcoin Block Parser (BIP141 Witness Commitment + Merkle Root)
// ============================================================================

const MAX_BLOCK_BYTES = 4_000_000
const MAX_TXS = 1_000_000

class BlockReader {
  pos = 0
  constructor(readonly data: Uint8Array) {}
  take(n: number): Uint8Array {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.data.length - this.pos) throw new Error('truncated Bitcoin data')
    const result = this.data.subarray(this.pos, this.pos + n)
    this.pos += n
    return result
  }
  number(n: number): number {
    const b = this.take(n)
    let v = 0
    for (let i = n - 1; i >= 0; i--) v = v * 256 + b[i]
    return v
  }
  varint(): number {
    const first = this.number(1)
    if (first < 253) return first
    const n = first === 253 ? 2 : first === 254 ? 4 : 8
    const b = this.take(n)
    let value = 0n
    for (let i = n - 1; i >= 0; i--) value = value * 256n + BigInt(b[i])
    if (value < (n === 2 ? 253n : n === 4 ? 65536n : 4294967296n) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('noncanonical or oversized compact size')
    }
    return Number(value)
  }
  blob(): Uint8Array { return this.take(this.varint()) }
}

export interface RawBitcoinInput { txid: string; vout: number; witness: Uint8Array[] }
export interface RawBitcoinTransaction { txid: string; wtxid: string; inputs: RawBitcoinInput[]; segwit: boolean; size: number; weight: number }
export interface RawBitcoinHeader { hash: string; prevHash: string; merkleRoot: string; version: number; time: number; bits: number; nonce: number }
export interface RawBitcoinBlock { header: RawBitcoinHeader; transactions: RawBitcoinTransaction[] }

function blockMerkleRoot(hashes: Uint8Array[]): Uint8Array {
  if (!hashes.length) throw new Error('empty merkle tree')
  let level = hashes
  while (level.length > 1) {
    const next: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length && equalBytes(level[i], level[i + 1])) throw new Error('mutated merkle tree')
      next.push(doubleSha256(concatBytes(level[i], level[i + 1] ?? level[i])))
    }
    level = next
  }
  return level[0]
}

export function parseRawBitcoinBlock(raw: Uint8Array): RawBitcoinBlock {
  if (raw.length > MAX_BLOCK_BYTES || raw.length < 81) throw new Error('block size out of bounds')
  const r = new BlockReader(raw)
  const headerBytes = r.take(80)
  const h = new BlockReader(headerBytes)
  const version = h.number(4)
  const prevHash = displayHash(h.take(32))
  const root = h.take(32)
  const time = h.number(4), bits = h.number(4), nonce = h.number(4)
  const header = { hash: hashDisplayHex(headerBytes), prevHash, merkleRoot: displayHash(root), version, time, bits, nonce }
  const count = r.varint()
  if (count < 1 || count > MAX_TXS || count > (raw.length - r.pos) / 60) throw new Error('transaction count out of bounds')
  const transactions: RawBitcoinTransaction[] = []
  const ids: Uint8Array[] = [], witnessIds: Uint8Array[] = []
  let coinbaseOutputs: Uint8Array[] = []
  for (let t = 0; t < count; t++) {
    const start = r.pos
    r.take(4)
    let segwit = false
    if (raw[r.pos] === 0) {
      if (raw[r.pos + 1] !== 1) throw new Error('invalid witness marker or flag')
      r.take(2); segwit = true
    }
    const bodyStart = r.pos
    const inputCount = r.varint()
    if (!inputCount || inputCount > (raw.length - r.pos) / 41) throw new Error('input count out of bounds')
    const inputs: RawBitcoinInput[] = []
    for (let i = 0; i < inputCount; i++) {
      const txid = displayHash(r.take(32))
      const vout = r.number(4)
      r.blob(); r.take(4)
      inputs.push({ txid, vout, witness: [] })
    }
    const outputCount = r.varint()
    if (!outputCount || outputCount > (raw.length - r.pos) / 9) throw new Error('output count out of bounds')
    const outputs: Uint8Array[] = []
    for (let i = 0; i < outputCount; i++) { r.take(8); outputs.push(r.blob()) }
    const bodyEnd = r.pos
    if (segwit) {
      for (const input of inputs) {
        const items = r.varint()
        if (items > raw.length - r.pos) throw new Error('witness count out of bounds')
        for (let i = 0; i < items; i++) input.witness.push(Uint8Array.from(r.blob()))
      }
      if (inputs.every(input => input.witness.length === 0)) throw new Error('superfluous witness marker')
    }
    r.take(4)
    const stripped = segwit
      ? concatBytes(raw.subarray(start, start + 4), raw.subarray(bodyStart, bodyEnd), raw.subarray(r.pos - 4, r.pos))
      : raw.subarray(start, r.pos)
    const id = doubleSha256(stripped)
    const wid = segwit ? doubleSha256(raw.subarray(start, r.pos)) : id
    const coinbase = inputs.length === 1 && inputs[0].txid === '00'.repeat(32) && inputs[0].vout === 0xffffffff
    if (coinbase !== (t === 0)) throw new Error('invalid coinbase position')
    if (t === 0) coinbaseOutputs = outputs
    ids.push(id); witnessIds.push(t === 0 ? new Uint8Array(32) : wid)
    const size = r.pos - start
    transactions.push({ txid: displayHash(id), wtxid: displayHash(wid), inputs, segwit, size, weight: stripped.length * 3 + size })
  }
  if (r.pos !== raw.length) throw new Error('trailing bytes after transactions')
  if (!equalBytes(blockMerkleRoot(ids), root)) throw new Error('block merkle root mismatch')
  let commitment: Uint8Array | undefined
  for (const script of coinbaseOutputs) {
    if (script.length >= 38 && bytesToHex(script.subarray(0, 6)) === '6a24aa21a9ed') commitment = script.subarray(6, 38)
  }
  if (commitment) {
    const items = transactions[0].inputs[0].witness
    if (items.length !== 1 || items[0].length !== 32) throw new Error('invalid coinbase witness reserved value')
    if (!equalBytes(doubleSha256(concatBytes(blockMerkleRoot(witnessIds), items[0])), commitment)) {
      throw new Error('witness commitment mismatch')
    }
  } else if (transactions.some(tx => tx.segwit)) {
    throw new Error('witness without commitment')
  }
  return { header, transactions }
}

// ============================================================================
// RPC Transaction Binary Binding & Checkpoint Inclusion Trace
// ============================================================================

/** Bind RPC fields to serialized Bitcoin transaction bytes including witness stack. */
export function verifyRpcTransactionFields(tx: BitcoinTx, coinbase = false): void {
  if (!/^[a-fA-F0-9]{64}$/.test(tx.txid) ||
      (tx.hash !== undefined && !/^[a-fA-F0-9]{64}$/.test(tx.hash)))
    throw new Error('Invalid RPC transaction hash')
  if (typeof tx.hex !== 'string' || !/^(?:[a-fA-F0-9]{2})+$/.test(tx.hex))
    throw new Error('Missing raw Bitcoin transaction')
  const raw = hexToBytes(tx.hex)
  if (raw.length < 10) throw new Error('Truncated raw Bitcoin transaction')
  let pos = 0
  const match = (bytes: Uint8Array): void => {
    if (!equalBytes(raw.subarray(pos, pos + bytes.length), bytes))
      throw new Error(`Raw transaction field mismatch: ${tx.txid}`)
    pos += bytes.length
  }
  const script = (hexStr: string | undefined): void => {
    if (typeof hexStr !== 'string' || !/^(?:[a-fA-F0-9]{2})*$/.test(hexStr))
      throw new Error('Invalid indexed script')
    match(compactSize(hexStr.length / 2))
    match(hexToBytes(hexStr))
  }
  const u32 = (value: number | undefined): void => {
    if (!Number.isInteger(value) || value! < 0 || value! > 0xffffffff)
      throw new Error('Missing or invalid uint32')
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, value!, true)
    match(bytes)
  }
  if (new DataView(raw.buffer, raw.byteOffset, 4).getInt32(0, true) !== tx.version) {
    throw new Error('Raw tx version mismatch')
  }
  pos = 4
  const segwit = raw[pos] === 0
  if (segwit) match(Uint8Array.of(0, 1))
  const bodyStart = pos
  match(compactSize(tx.vin.length))
  for (const input of tx.vin) {
    if (coinbase
      ? input.txid !== undefined || input.vout !== undefined || input.scriptSig !== undefined
      : input.coinbase !== undefined || !/^[a-fA-F0-9]{64}$/.test(input.txid ?? ''))
      throw new Error('Invalid indexed outpoint')
    match(coinbase ? new Uint8Array(32) : reverseBytes(hexToBytes(input.txid!)))
    u32(coinbase ? 0xffffffff : input.vout)
    script(coinbase ? input.coinbase : input.scriptSig?.hex)
    u32(input.sequence)
  }
  match(compactSize(tx.vout.length))
  for (const [index, output] of tx.vout.entries()) {
    const sats = Math.round(output.value * 1e8)
    if (output.n !== index || !Number.isSafeInteger(sats) || sats < 0 || sats / 1e8 !== output.value)
      throw new Error('Invalid indexed output')
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setBigUint64(0, BigInt(sats), true)
    match(bytes)
    script(output.scriptPubKey?.hex)
  }
  const bodyEnd = pos
  for (const input of tx.vin) {
    const items = input.txinwitness === undefined ? [] : input.txinwitness
    if (!Array.isArray(items) || (!segwit && items.length)) throw new Error('Unexpected witness')
    if (segwit) {
      match(compactSize(items.length))
      for (const item of items) script(item)
    }
  }
  const locktimeOffset = pos
  u32(tx.locktime)
  if (pos !== raw.length) throw new Error('Raw transaction length mismatch')
  const stripped = segwit
    ? concatBytes(raw.subarray(0, 4), raw.subarray(bodyStart, bodyEnd), raw.subarray(locktimeOffset))
    : raw
  if (hashDisplayHex(stripped) !== tx.txid.toLowerCase()) throw new Error('Raw transaction txid mismatch')
  if (tx.hash !== undefined && hashDisplayHex(raw) !== tx.hash.toLowerCase())
    throw new Error('Raw transaction wtxid mismatch')
  if ((tx.size !== undefined && tx.size !== raw.length) ||
      (tx.weight !== undefined && tx.weight !== stripped.length * 3 + raw.length))
    throw new Error('Raw transaction size or weight mismatch')
}

export interface TrustedBitcoinCheckpoint { height: number; hash: string }
export interface BitcoinInclusionRpc {
  (method: 'getblockhash', height: number): Promise<string>
  (method: 'getblock', hash: string, verbosity: 0): Promise<string>
}
export interface BitcoinWitnessCandidate {
  height: number
  blockHash: string
  txid: string
  vin: number
  witness: Uint8Array
}

/** Bounded, checkpoint-anchored raw-witness trace, NOT Tacit protocol acceptance. */
export async function bitcoinInclusionTrace(
  rpc: BitcoinInclusionRpc,
  checkpoint: TrustedBitcoinCheckpoint,
  start: number,
  end: number,
): Promise<BitcoinWitnessCandidate[]> {
  if (!Number.isSafeInteger(checkpoint.height) || checkpoint.height < 0 ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < checkpoint.height || end < start || end - checkpoint.height >= 16) {
    throw new Error('invalid bounded checkpoint range')
  }
  if (!/^[0-9a-fA-F]{64}$/.test(checkpoint.hash)) throw new Error('invalid checkpoint hash')
  if (Math.floor(checkpoint.height / 2016) !== Math.floor(end / 2016)) {
    throw new Error('retarget boundary requires full-period proof context')
  }
  const hashes: string[] = []
  const candidates: BitcoinWitnessCandidate[] = []
  let previous: string | undefined
  let bits: number | undefined
  for (let height = checkpoint.height; height <= end; height++) {
    const reported = await rpc('getblockhash', height)
    if (typeof reported !== 'string' || !/^[0-9a-fA-F]{64}$/.test(reported)) throw new Error('invalid RPC block hash')
    const hash = reported.toLowerCase()
    if (height === checkpoint.height && hash !== checkpoint.hash.toLowerCase()) throw new Error('checkpoint mismatch')
    const rawHex = await rpc('getblock', hash, 0)
    if (typeof rawHex !== 'string' || rawHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(rawHex)) {
      throw new Error('invalid raw block')
    }
    const raw = hexToBytes(rawHex)
    const header = parseBitcoinHeader(raw.subarray(0, 80))
    if (!header.meetsPowTarget || header.hash !== hash) throw new Error('block hash or PoW mismatch')
    if (previous !== undefined && header.previousHash !== previous) throw new Error('block linkage mismatch')
    if (bits !== undefined && header.bits !== bits) throw new Error('unexpected nBits change')
    const block = parseRawBitcoinBlock(raw)
    if (block.header.hash !== hash) throw new Error('raw block header mismatch')
    hashes.push(hash)
    previous = hash
    bits = header.bits
    if (height < start) continue
    for (const tx of block.transactions) {
      for (let vin = 0; vin < tx.inputs.length; vin++) {
        for (const witness of tx.inputs[vin].witness) {
          if (witness.length >= 5) {
            for (let k = 0; k + 5 <= witness.length; k++) {
              if (equalBytes(witness.subarray(k, k + MAGIC.length), MAGIC)) {
                candidates.push({ height, blockHash: hash, txid: tx.txid, vin, witness: Uint8Array.from(witness) })
                break
              }
            }
          }
        }
      }
    }
  }
  for (let i = 0; i < hashes.length; i++) {
    const again = await rpc('getblockhash', checkpoint.height + i)
    if (typeof again !== 'string' || again.toLowerCase() !== hashes[i]) throw new Error('reorg during trace')
  }
  return candidates
}

// ============================================================================
// SPEC §3.1 Single-Leaf NUMS Taproot Commit-Reveal Check
// ============================================================================

const NUMS = hexToBytes('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0')

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const prefix = sha256(utf8ToBytes(tag))
  return sha256(concatBytes(prefix, prefix, ...parts))
}

/** Check SPEC §3.1 single-leaf NUMS commit against a supplied previous transaction. */
export function checkTacitCommitReveal(reveal: BitcoinTx, previous: BitcoinTx): boolean {
  const input = reveal.vin?.[0]
  const witness = input?.txinwitness
  if (!canonicalRevealAtInput(reveal, 0) || !witness || input?.txid?.toLowerCase() !== previous.txid?.toLowerCase() ||
      !Number.isSafeInteger(input.vout) || input.vout! < 0 || input.vout! >= previous.vout.length) return false
  const [sig, scriptHex, controlHex] = witness
  if (!sig || !scriptHex || !controlHex || !/^(?:[0-9a-fA-F]{2})+$/.test(scriptHex)) return false
  const control = hexToBytes(controlHex)
  if (!equalBytes(control.subarray(1), NUMS)) return false
  const script = hexToBytes(scriptHex)
  const leaf = taggedHash('TapLeaf', Uint8Array.of(0xc0), compactSize(script.length), script)
  const tweak = taggedHash('TapTweak', NUMS, leaf)
  const scalar = BigInt(`0x${bytesToHex(tweak)}`)
  if (scalar >= secp256k1.CURVE.n) return false
  try {
    const point = secp256k1.ProjectivePoint.fromHex(Uint8Array.from([0x02, ...NUMS]))
      .add(secp256k1.ProjectivePoint.BASE.multiply(scalar))
    if (point.equals(secp256k1.ProjectivePoint.ZERO)) return false
    const compressed = point.toRawBytes(true)
    const output = previous.vout[input.vout!]?.scriptPubKey?.hex
    return (control[0] & 1) === (compressed[0] & 1) &&
      typeof output === 'string' && output.toLowerCase() === `5120${bytesToHex(compressed.subarray(1))}`
  } catch {
    return false
  }
}


// ============================================================================
// Bitcoin Merkle Inclusion Verification (SHA-256d)
// ============================================================================

/** Compute the display-order Bitcoin Merkle root from a display-order txid and branch. */
export function computeMerkleRootFromBranch(
  txid: string,
  index: number,
  branch: readonly Uint8Array[],
): string {
  const leaf = hexToBytes(txid)
  if (leaf.length !== 32) throw new Error(`Invalid 32-byte txid: ${txid}`)
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Invalid txIndex: ${index}`)
  let hash = reverseBytes(leaf)
  let idx = index
  for (const sibling of branch) {
    if (sibling.length !== 32) throw new Error('Invalid 32-byte Merkle branch hash')
    hash = idx % 2 === 0 ? hashPair(hash, sibling) : hashPair(sibling, hash)
    idx = idx >> 1
  }
  return displayHash(hash)
}

/** Expected Merkle branch length for a Bitcoin block with `nTx` transactions. */
export function expectedMerkleDepth(nTx: number): number {
  if (!Number.isSafeInteger(nTx) || nTx < 1) throw new Error(`Invalid nTx: ${nTx}`)
  return nTx === 1 ? 0 : Math.ceil(Math.log2(nTx))
}

/** Verify Merkle inclusion; enforces `index < nTx` and exact depth when `nTx` is supplied. */
export function verifyMerkleBranch(
  txid: string,
  index: number,
  branch: readonly Uint8Array[],
  merkleRoot: string,
  nTx?: number,
): boolean {
  try {
    if (nTx !== undefined) {
      if (!Number.isSafeInteger(nTx) || nTx < 1 || index >= nTx) return false
      if (branch.length !== expectedMerkleDepth(nTx)) return false
    }
    return computeMerkleRootFromBranch(txid, index, branch).toLowerCase() === merkleRoot.toLowerCase()
  } catch {
    return false
  }
}

// ============================================================================
// Strict-Source RPC Capture Validation
//
// Ingest-side field validation for Bitcoin Core verbosity-3 RPC data before it
// becomes IPLD nodes. These are source-integrity checks only — no protocol or
// consensus interpretation.
// ============================================================================

export function sourceInteger(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max)
    throw new Error(`Missing or invalid ${label} in strict source`)
}

export function sourceHex(value: unknown, length: number | null, label: string): void {
  if (typeof value !== 'string' || (length !== null && value.length !== length * 2) ||
    value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value))
    throw new Error(`Missing or invalid ${label} in strict source`)
}

function sourceAmount(value: unknown, label: string): void {
  if (typeof value !== 'number' || value < 0) throw new Error(`Missing or invalid ${label} in strict source`)
  btcToSatoshis(value)
}

/** Validate block identity plus every selected Tacit transaction in strict-source input order. */
export function validateStrictSourceBlock(block: BitcoinBlock): void {
  sourceHex(block.hash, 32, 'block hash')
  sourceInteger(block.height, 'block height')
  sourceInteger(block.time, 'block time', 0xffffffff)
  if (!Array.isArray(block.tx)) throw new Error('Missing or invalid block tx array in strict source')
  let previousIndex = -1
  for (const tx of block.tx) {
    if (!txHasTacitEnvelopeStart(tx)) continue
    validateStrictSourceTx(tx, block.nTx)
    if (previousIndex >= 0 && tx.tx_index! <= previousIndex)
      throw new Error('Non-increasing tx_index in strict source')
    previousIndex = tx.tx_index!
  }
}

/** Validate a selected Bitcoin Core transaction before building strict-source DAG nodes. */
export function validateStrictSourceTx(tx: BitcoinBlock['tx'][number], totalTx: number | undefined): void {
  sourceInteger(totalTx, 'block nTx')
  sourceInteger(tx.tx_index, 'tx_index')
  if ((tx.tx_index as number) >= (totalTx as number)) throw new Error('tx_index exceeds block nTx in strict source')
  sourceHex(tx.txid, 32, 'txid')
  if (!Number.isInteger(tx.version) || (tx.version as number) < -0x80000000 || (tx.version as number) > 0x7fffffff)
    throw new Error('Missing or invalid version in strict source')
  sourceInteger(tx.locktime, 'locktime', 0xffffffff)
  if (tx.hash !== undefined) sourceHex(tx.hash, 32, 'wtxid hash')
  if (tx.hex !== undefined) sourceHex(tx.hex, null, 'serialized transaction hex')
  if (tx.size !== undefined) sourceInteger(tx.size, 'size')
  if (tx.weight !== undefined) sourceInteger(tx.weight, 'weight')
  if (tx.fee !== undefined) sourceAmount(tx.fee, 'fee')
  if (!Array.isArray(tx.vin) || !tx.vin.length || !Array.isArray(tx.vout))
    throw new Error('Missing vin/vout in strict source')
  tx.vin.forEach((vin, index) => {
    if (vin.coinbase !== undefined)
      throw new Error(`Coinbase vin[${index}] cannot carry a Tacit reveal in strict source`)
    sourceHex(vin.txid, 32, `vin[${index}].txid`)
    sourceInteger(vin.vout, `vin[${index}].vout`, 0xffffffff)
    sourceInteger(vin.sequence, `vin[${index}].sequence`, 0xffffffff)
    const legacyInput = vin.txinwitness === undefined && typeof vin.scriptSig?.hex === 'string'
    if ((!legacyInput && !Array.isArray(vin.txinwitness)) ||
      vin.txinwitness?.some(w => typeof w !== 'string' || w.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(w)))
      throw new Error(`Missing or invalid vin[${index}].txinwitness in strict source`)
    if (!vin.prevout) {
      throw new Error(`Missing verbosity-3 vin[${index}].prevout in strict source`)
    }
    if (vin.prevout.height !== undefined) sourceInteger(vin.prevout.height, `vin[${index}].prevout.height`)
    if (vin.prevout.generated !== undefined && typeof vin.prevout.generated !== 'boolean')
      throw new Error(`Invalid vin[${index}].prevout.generated in strict source`)
    sourceAmount(vin.prevout.value, `vin[${index}].prevout.value`)
    sourceHex(vin.prevout.scriptPubKey?.hex, null, `vin[${index}].prevout.scriptPubKey.hex`)
  })
  tx.vout.forEach((vout, index) => {
    sourceAmount(vout.value, `vout[${index}].value`)
    if (vout.n !== index) throw new Error(`Missing or mismatched vout[${index}].n in strict source`)
    sourceHex(vout.scriptPubKey?.hex, null, `vout[${index}].scriptPubKey.hex`)
  })
  if (tx.hex !== undefined) verifyStrictSourceHex(tx)
}

/**
 * Verify `tx.hex` round-trips through the indexed fields: the stripped
 * serialization must hash to `tx.txid`, the full BIP-144 bytes must equal
 * `tx.hex` (and hash to `tx.hash` when present), and `size`/`weight` must
 * match. Strict fields are already validated by `validateStrictSourceTx`.
 */
function verifyStrictSourceHex(tx: BitcoinBlock['tx'][number]): void {
  const normalized = {
    version: tx.version as number,
    locktime: tx.locktime as number,
    vin: tx.vin.map(vin => ({
      txid: hexToBytes(vin.txid ?? '00'.repeat(32)),
      vout: vin.vout ?? 0,
      sig: hexToBytes(vin.scriptSig?.hex ?? ''),
      sequence: vin.sequence ?? 0,
      witness: (vin.txinwitness ?? []).map(hexToBytes),
    })),
    vout: tx.vout.map(vout => ({
      value: btcToSatoshis(vout.value),
      pubkey: hexToBytes(vout.scriptPubKey?.hex ?? ''),
    })),
  }
  const raw = serializeBitcoinTx(normalized)
  const expected = hexToBytes(tx.hex as string)
  if (!equalBytes(raw, expected))
    throw new Error(`Raw transaction field mismatch in strict source: ${tx.txid}`)
  const stripped = serializeBitcoinTx({ ...normalized, vin: normalized.vin.map(v => ({ ...v, witness: [] })) })
  if (hashDisplayHex(stripped) !== tx.txid.toLowerCase())
    throw new Error(`Raw transaction txid field mismatch in strict source: ${tx.txid}`)
  if (tx.hash !== undefined && hashDisplayHex(raw) !== tx.hash.toLowerCase())
    throw new Error(`Raw transaction wtxid field mismatch in strict source: ${tx.txid}`)
  if (tx.size !== undefined && tx.size !== raw.length)
    throw new Error(`Raw transaction size field mismatch in strict source: ${tx.txid}`)
  if (tx.weight !== undefined && tx.weight !== stripped.length * 3 + raw.length)
    throw new Error(`Raw transaction weight field mismatch in strict source: ${tx.txid}`)
}

/** Validate a selected transaction while retaining the RPC's actual field presence. */
export function captureRpcTx(tx: BitcoinTx, txIndex: number, blockTxCount: number): BitcoinTx {
  validateStrictSourceTx({ ...tx, tx_index: txIndex }, blockTxCount)
  return { ...tx, tx_index: txIndex }
}

// ============================================================================
// Bitcoin Header Serialization & Proof-of-Work Verification
// ============================================================================

/** Decode compact nBits, rejecting negative, zero, overflow, and out-of-limit targets. */
export function compactBitsTarget(bits: number, powLimit = MAINNET_POW_LIMIT): bigint {
  if (!Number.isInteger(bits) || bits < 0 || bits > 0xffffffff) throw new Error('Invalid compact bits')
  const size = bits >>> 24
  const word = bits & 0x007fffff
  if ((bits & 0x00800000) !== 0 || word === 0) throw new Error('Invalid compact target')
  if (word !== 0 && (size > 34 || (word > 0xff && size > 33) || (word > 0xffff && size > 32))) {
    throw new Error('Compact target overflow')
  }
  const target = size <= 3 ? BigInt(word >>> (8 * (3 - size))) : BigInt(word) << BigInt(8 * (size - 3))
  if (target === 0n || target > powLimit) throw new Error('Target outside network PoW limit')
  return target
}

/** Canonical 80-byte Bitcoin block header serialization (display-order hex inputs). */
export function serializeBlockHeader(fields: {
  version: number
  previousblockhash: string
  merkleroot: string
  time: number
  bits: string
  nonce: number
}): Uint8Array {
  const header = new Uint8Array(80)
  const view = new DataView(header.buffer)
  view.setInt32(0, fields.version, true)
  header.set(reverseBytes(hexToBytes(fields.previousblockhash)), 4)
  header.set(reverseBytes(hexToBytes(fields.merkleroot)), 36)
  view.setUint32(68, fields.time, true)
  view.setUint32(72, parseInt(fields.bits, 16), true)
  view.setUint32(76, fields.nonce, true)
  return header
}

export interface HeaderPowOptions {
  /** Bitcoin network for PoW limit & default mainnet genesis reference target (default: 'mainnet'). */
  network?: BitcoinNetwork
  /** Explicit maximum allowed target (lower = harder). Overrides referenceBits / maxTargetMultiplier. */
  maxTarget?: bigint
  /** Reference compact nBits (number or 8-char hex) for minimum difficulty floor. Defaults to MAINNET_GENESIS_BITS on mainnet. */
  referenceBits?: string | number
  /** Safety multiplier on reference target (default: 3 => difficulty >= referenceDifficulty / 3). */
  maxTargetMultiplier?: number
}

export interface HeaderPowVerification {
  readonly hash: string
  readonly target: bigint
  readonly maxTarget: bigint
}

/**
 * Verify a captured Bitcoin header: 80-byte serialization → double-SHA256 →
 * block.hash match, compact-bits target within the network PoW limit, the
 * target within the minimum-difficulty floor (reference target × multiplier),
 * and the header hash meeting the target.
 */
export function verifyBlockHeaderPow(block: BitcoinBlock, options: HeaderPowOptions = {}): HeaderPowVerification {
  sourceHex(block.hash, 32, 'block hash')
  const previousblockhash = block.height === 0 && !block.previousblockhash
    ? '00'.repeat(32)
    : block.previousblockhash
  sourceHex(previousblockhash, 32, 'previousblockhash')
  sourceHex(block.merkleroot, 32, 'merkleroot')
  sourceHex(block.bits, 4, 'bits')
  if (!Number.isInteger(block.version) || block.version! < -0x80000000 || block.version! > 0x7fffffff)
    throw new Error('Missing or invalid version in strict source')
  sourceInteger(block.time, 'time', 0xffffffff)
  sourceInteger(block.nonce, 'nonce', 0xffffffff)

  const headerBytes = serializeBlockHeader({
    version: block.version!,
    previousblockhash: previousblockhash!,
    merkleroot: block.merkleroot!,
    time: block.time,
    bits: block.bits!,
    nonce: block.nonce!,
  })
  const headerHash = hashDisplayHex(headerBytes)
  if (headerHash !== block.hash.toLowerCase())
    throw new Error(`Block #${block.height}: header hash ${headerHash} does not match block.hash ${block.hash}`)

  const network = options.network ?? 'mainnet'
  const networkLimit = powLimitForNetwork(network)
  const target = compactBitsTarget(parseInt(block.bits!, 16), networkLimit)

  let maxTarget: bigint
  if (options.maxTarget !== undefined) {
    if (options.maxTarget <= 0n || options.maxTarget > networkLimit)
      throw new RangeError('maxTarget must be > 0 and <= network PoW limit')
    maxTarget = options.maxTarget
  } else if (options.referenceBits !== undefined || network === 'mainnet') {
    let refBits: number
    if (typeof options.referenceBits === 'string') {
      if (!/^[0-9a-fA-F]{8}$/.test(options.referenceBits)) throw new Error('Invalid referenceBits hex')
      refBits = parseInt(options.referenceBits, 16)
    } else {
      refBits = options.referenceBits ?? MAINNET_GENESIS_BITS
    }
    const refTarget = compactBitsTarget(refBits, networkLimit)
    const multiplier = options.maxTargetMultiplier ?? DEFAULT_MAX_TARGET_MULTIPLIER
    if (!Number.isSafeInteger(multiplier) || multiplier < 1)
      throw new RangeError('maxTargetMultiplier must be a safe integer >= 1')
    const scaled = refTarget * BigInt(multiplier)
    maxTarget = scaled > networkLimit ? networkLimit : scaled
  } else {
    maxTarget = networkLimit
  }

  if (target > maxTarget)
    throw new Error(`Block #${block.height}: target exceeds minimum difficulty floor (bits=${block.bits})`)
  if (BigInt('0x' + headerHash) > target)
    throw new Error(`Block #${block.height}: header hash does not meet PoW target`)
  return { hash: headerHash, target, maxTarget }
}

/** Reject malformed block identity/header fields independently of transaction payload shape. */
export function validateRpcBlockHeader(block: BitcoinBlock, height: number): void {
  if (!Number.isSafeInteger(height) || block.height !== height ||
      !/^[0-9a-fA-F]{64}$/.test(block.hash) ||
      (height > 0
        ? !/^[0-9a-fA-F]{64}$/.test(block.previousblockhash ?? '')
        : block.previousblockhash != null && block.previousblockhash !== '00'.repeat(32)) ||
      !Number.isSafeInteger(block.time) || block.time < 0 || block.time > 0xffffffff ||
      !Number.isSafeInteger(block.nTx) || block.nTx! < 1)
    throw new Error(`Incomplete or mismatched Bitcoin RPC block #${height}`)
  if (!/^[0-9a-fA-F]{64}$/.test(block.merkleroot ?? '') ||
      !Number.isInteger(block.version) || block.version! < -0x80000000 || block.version! > 0x7fffffff ||
      !/^[0-9a-fA-F]{8}$/.test(block.bits ?? '') ||
      !Number.isInteger(block.nonce) || block.nonce! < 0 || block.nonce! > 0xffffffff)
    throw new Error(`Missing or invalid Bitcoin header fields at #${height}`)
}

/** Reject malformed block identity even when the scan found no Tacit carrier. */
export function validateRpcBlock(block: BitcoinBlock, height: number, options?: { verifyPow?: boolean | HeaderPowOptions }): void {
  validateRpcBlockHeader(block, height)
  if (!Array.isArray(block.tx) || block.tx.length !== block.nTx)
    throw new Error(`Incomplete or mismatched Bitcoin RPC block #${height}`)
  if (options?.verifyPow) {
    verifyBlockHeaderPow(block, options.verifyPow === true ? {} : options.verifyPow)
  }
}

// ============================================================================
// Captured Raw-Block Verification
// ============================================================================

function rawVerificationHeader(block: BitcoinBlock): Uint8Array {
  const previousblockhash = block.previousblockhash ?? (block.height === 0 ? '00'.repeat(32) : '')
  if (block.height === 0 && previousblockhash !== '00'.repeat(32)) throw new Error('Invalid genesis parent')
  if (!/^[0-9a-fA-F]{64}$/.test(block.hash) || !/^[0-9a-fA-F]{64}$/.test(previousblockhash) ||
      !/^[0-9a-fA-F]{64}$/.test(block.merkleroot ?? '') || !/^[0-9a-fA-F]{8}$/.test(block.bits ?? '') ||
      !Number.isInteger(block.version) || !Number.isInteger(block.nonce) || !Number.isSafeInteger(block.time) ||
      block.time < 0 || block.time > 0xffffffff || block.nonce! < 0 || block.nonce! > 0xffffffff ||
      block.version! < -0x80000000 || block.version! > 0x7fffffff)
    throw new Error('Incomplete header fields for raw verification')
  return serializeBlockHeader({
    version: block.version!,
    previousblockhash,
    merkleroot: block.merkleroot!,
    time: block.time,
    bits: block.bits!,
    nonce: block.nonce!,
  })
}

/** Rebuild the consensus block from captured header fields + raw tx hex. */
export function rawBlockBytes(block: BitcoinBlock): Uint8Array {
  if (!Array.isArray(block.tx) || !block.tx.length) throw new Error('No transactions to verify')
  const parts: Uint8Array[] = [rawVerificationHeader(block), compactSize(block.tx.length)]
  for (const tx of block.tx) {
    if (typeof tx.hex !== 'string' || tx.hex.length === 0 || tx.hex.length % 2 !== 0 ||
        !/^[0-9a-fA-F]+$/.test(tx.hex))
      throw new Error(`Missing raw transaction hex for ${tx.txid}`)
    parts.push(hexToBytes(tx.hex))
  }
  return concatBytes(...parts)
}

export interface VerifiedBlock { hash: string; txCount: number; powTarget: bigint }

/**
 * Locally verify a captured block: header hash/PoW, parent link, raw merkle
 * root, and txid order. This is local consensus-shape verification, not a
 * difficulty-retarget or full chain-work proof.
 */
export function verifyCapturedBlock(
  block: BitcoinBlock,
  expectedPrevious: string | undefined,
  network: BitcoinNetwork = 'mainnet',
): VerifiedBlock {
  const header = parseBitcoinHeader(rawVerificationHeader(block), powLimitForNetwork(network))
  if (header.hash !== block.hash.toLowerCase()) throw new Error(`Header hash mismatch at ${block.height}`)
  if (!header.meetsPowTarget) throw new Error(`Proof of work not met at ${block.height}`)
  if (expectedPrevious !== undefined && header.previousHash !== expectedPrevious)
    throw new Error(`Header parent mismatch at ${block.height}`)
  const raw = parseRawBitcoinBlock(rawBlockBytes(block))
  if (block.nTx !== undefined && block.nTx !== raw.transactions.length)
    throw new Error(`Block transaction count mismatch at ${block.height}`)
  if (raw.header.hash !== header.hash) throw new Error(`Raw header mismatch at ${block.height}`)
  if (raw.header.merkleRoot !== header.merkleRoot) throw new Error(`Merkle field mismatch at ${block.height}`)
  if (raw.transactions.length !== block.tx.length) throw new Error(`Tx count mismatch at ${block.height}`)
  for (let i = 0; i < block.tx.length; i++) {
    const tx = block.tx[i]
    if ((tx.tx_index !== undefined && tx.tx_index !== i) ||
        (tx.hash !== undefined && tx.hash.toLowerCase() !== raw.transactions[i].wtxid) ||
        (tx.size !== undefined && tx.size !== raw.transactions[i].size) ||
        (tx.weight !== undefined && tx.weight !== raw.transactions[i].weight))
      throw new Error(`Transaction metadata mismatch at ${block.height}:${i}`)
    verifyRpcTransactionFields(tx, i === 0)
    if (raw.transactions[i].txid !== block.tx[i].txid.toLowerCase())
      throw new Error(`Txid order mismatch at ${block.height}:${i}`)
  }
  return { hash: header.hash, txCount: raw.transactions.length, powTarget: header.target }
}
