/**
 * Upper-layer protocol decoding, validation, inclusion-proof, commit-reveal,
 * and preflight routines for downstream wallets and edge validators.
 *
 * Intentionally separated from `DagTacitGenerator`: the indexer captures every
 * magic-bearing witness item verbatim and never performs structural decoding
 * or consensus validation.
 */

export {
  parseBitcoinHeader,
  sourceInteger,
  sourceHex,
  validateStrictSourceBlock,
  validateStrictSourceTx,
  captureRpcTx,
  compactBitsTarget,
  serializeBlockHeader,
  verifyBlockHeaderPow,
  validateRpcBlockHeader,
  validateRpcBlock,
  rawBlockBytes,
  verifyCapturedBlock,
  headerLinksToPrevious,
  MAINNET_POW_LIMIT,
  SIGNET_POW_LIMIT,
  REGTEST_POW_LIMIT,
  MAINNET_GENESIS_BITS,
  DEFAULT_MAX_TARGET_MULTIPLIER,
  powLimitForNetwork,
  parseRawBitcoinBlock,
  buildMerkleBranch,
  computeMerkleRootFromBranch,
  expectedMerkleDepth,
  verifyMerkleBranch,
  verifyRpcTransactionFields,
  bitcoinInclusionTrace,
  checkTacitCommitReveal,
  type HeaderPowOptions,
  type HeaderPowVerification,
  type VerifiedBlock,
  type RawBitcoinHeader,
  type ParsedBitcoinHeader,
  type RawBitcoinInput,
  type RawBitcoinTransaction,
  type RawBitcoinBlock,
  type BitcoinWitnessCandidate,
  type TrustedBitcoinCheckpoint,
  type BitcoinInclusionRpc,
} from './bitcoin.ts'

export * from './envelope.ts'
export * from './wire.ts'

export {
  classifyOpcodeAcceptance,
  bn254ClosureDecision,
  linkTransparentNoteCandidates,
  captured,
  decoded,
  assessExternal,
  inspectOpcodePayload,
  type OpcodeView,
  type OpcodeAcceptance,
  type ArchivalOpcodeClass,
  type NoteOutpoint,
  type CandidateNote,
  type NoteLinkIssue,
  type CandidateNoteHistory,
  type EvidenceProvenance,
  type CheckName,
  type StateReadiness,
  type InputDisposition,
  type ValidationOutcome,
  type VerifiedCheck,
} from './rules.ts'

export {
  preflightBtcPoolSpend,
  preflightShieldHistory,
  selectPoolCarrierRecords,
  type CarrierRecord,
  type PoolCarrierDisposition,
  type PoolCarrierSelection,
  type SpendPreflightContext,
  type SpendPreflightDelta,
  type SpendPreflightResult,
  type ShieldHistoryBarReason,
  type ShieldHistoryResult,
  type ShieldHistorySource,
} from './rules.ts'

import {
  verifyMerkleBranch as _verifyMerkleBranch,
  bitcoinInclusionTrace as _bitcoinInclusionTrace,
  checkTacitCommitReveal as _checkTacitCommitReveal,
  headerLinksToPrevious as _headerLinksToPrevious,
  parseBitcoinHeader as _parseBitcoinHeader,
  powLimitForNetwork as _powLimitForNetwork,
  verifyRpcTransactionFields as _verifyRpcTransactionFields,
} from './bitcoin.ts'
import { LARGE_WITNESS_LINK_BYTES, RAW_CODEC, SCHEMA_VERSION, SHA256_CODE, type BitcoinNetwork } from '../common/config.ts'
import {
  classifyOpcodeAcceptance as _classifyOpcodeAcceptance,
  bn254ClosureDecision as _bn254ClosureDecision,
  linkTransparentNoteCandidates as _linkTransparentNoteCandidates,
} from './rules.ts'
import {
  assetOutputWire,
  candidateAssetAssociation,
  decodeTacitOperation,
  deriveAssetId,
  describeOpcode,
  outputCandidates,
  tacitOutputCount,
  type TacitOperation,
} from './wire.ts'
import {
  preflightBtcPoolSpend as _preflightBtcPoolSpend,
  preflightShieldHistory as _preflightShieldHistory,
  selectPoolCarrierRecords as _selectPoolCarrierRecords,
} from './rules.ts'
import { inspectOpcodePayload as _inspectOpcodePayload } from './rules.ts'
import * as dagCbor from '@ipld/dag-cbor'
import { CarReader } from '@ipld/car'
import { equals } from 'multiformats/bytes'
import { DagTacitWalker } from '../indexer/walker.ts'
import { assembleCarFile } from '../indexer/car.ts'
import { buildBlockManifest } from '../indexer/index.ts'
import {
  isIndexable,
  TacitEnvelopeScanner,
  type EnvelopeDiagnostic,
  type EnvelopeObservation,
  type EnvelopeScan,
  type EnvelopeStatus,
  type MalformedCarrier,
} from './envelope.ts'
import { bytesToHex, encodeNode, encodeRawLeaf, hashDisplayHex, serializeBitcoinTx } from '../common/codec.ts'
import { serializeBlockHeader } from './bitcoin.ts'
import { sha256 } from '@noble/hashes/sha2'
import { CID } from 'multiformats/cid'
import type { BitcoinBlock, BitcoinHeaderEvidence, BitcoinTx, Block, Tx, VinEntry, VoutEntry } from '../common/types.ts'
import type { CidBlockManifest } from '../indexer/index.ts'

// ============================================================================
// Typed Per-Input Record Projection
// ============================================================================

/** Minimal decoded transaction shape needed for typed record projection. */
export interface ProjectableTx {
  readonly cid: CID
  readonly node: Tx
  readonly vin: ReadonlyArray<{ readonly node: VinEntry; readonly witness: readonly Uint8Array[] }>
  readonly vout: ReadonlyArray<{ readonly node: VoutEntry }>
}

/** Minimal decoded Block CAR shape needed for typed record projection. */
export interface ProjectableBlock {
  readonly cid: CID
  readonly node: Block
  readonly header?: BitcoinHeaderEvidence
  readonly txs: ReadonlyArray<ProjectableTx>
}

export interface TacitDagRecord {
  readonly height: number
  readonly blockHash: string
  readonly blockCid: string
  readonly txid: string
  readonly txIndex: number
  readonly txCid: string
  readonly vin: number
  readonly item: number
  readonly frame: 'framed' | 'malformed'
  readonly vinCid: string
  readonly witnessCid: string | null
  readonly canonicalReveal: boolean
  readonly status: EnvelopeStatus | 'malformed'
  readonly opcodeByte: number | null
  readonly opcodeName: string | null
  readonly payload: Uint8Array | null
  readonly operation: TacitOperation | null
}

function asBitcoinTx(tx: ProjectableTx): BitcoinTx {
  return {
    txid: bytesToHex(tx.node.txid),
    vin: tx.vin.map(vin => ({ txinwitness: vin.witness.map(bytesToHex) })),
    vout: [],
  }
}

/** Project every magic-bearing Tacit carrier (framed or malformed) in a decoded block archive in Bitcoin order. */
export function projectTacitRecords(
  archive: ProjectableBlock,
  scanner: TacitEnvelopeScanner = new TacitEnvelopeScanner(),
): TacitDagRecord[] {
  const height = archive.node.height
  const blockHash = bytesToHex(archive.node.hash)
  const blockCid = archive.cid.toString()
  const records: TacitDagRecord[] = []

  let previousIndex = -1
  for (const tx of archive.txs) {
    if (tx.node.index <= previousIndex) throw new Error('Non-increasing transaction index in archived block')
    previousIndex = tx.node.index
    const scan = scanner.scan(asBitcoinTx(tx))
    if (!isIndexable(scan)) continue
    const txid = bytesToHex(tx.node.txid)
    const txRecords: TacitDagRecord[] = []
    for (const observation of scan.observations) {
      const vin = tx.vin[observation.vin]
      if (!vin) throw new Error(`Observation vin ${observation.vin} not in archived tx ${txid}`)
      const witnessEntry = vin.node.witness[observation.item]
      const witnessCid = CID.asCID(witnessEntry)?.toString() ?? null
      txRecords.push({
        height, blockHash, blockCid, txid,
        txIndex: tx.node.index, txCid: tx.cid.toString(),
        vin: observation.vin, item: observation.item, frame: 'framed',
        vinCid: tx.cid.toString(),
        witnessCid,
        canonicalReveal: observation.canonicalReveal,
        status: observation.status,
        opcodeByte: observation.opcodeByte,
        opcodeName: observation.opcodeName,
        payload: observation.payload,
        operation: decodeTacitOperation(observation.payload),
      })
    }
    for (const malformed of scan.malformed) {
      const vin = tx.vin[malformed.vin]
      if (!vin) throw new Error(`Malformed vin ${malformed.vin} not in archived tx ${txid}`)
      const witnessEntry = vin.node.witness[malformed.item]
      const witnessCid = CID.asCID(witnessEntry)?.toString() ?? null
      txRecords.push({
        height, blockHash, blockCid, txid,
        txIndex: tx.node.index, txCid: tx.cid.toString(),
        vin: malformed.vin, item: malformed.item, frame: 'malformed',
        vinCid: tx.cid.toString(),
        witnessCid,
        canonicalReveal: false,
        status: 'malformed',
        opcodeByte: null,
        opcodeName: null,
        payload: null,
        operation: null,
      })
    }
    txRecords.sort((a, b) => a.vin - b.vin || a.item - b.item)
    records.push(...txRecords)
  }
  return records
}

// ============================================================================
// Per-Block Envelope Scanning (Bitcoin order, structural only)
// ============================================================================

/** Per-transaction scan summary preserving both valid observations and separate diagnostics. */
export interface TxScanReport {
  readonly txid: string
  readonly txIndex: number
  readonly observations: readonly EnvelopeObservation[]
  readonly malformed: readonly MalformedCarrier[]
  readonly diagnostics: readonly EnvelopeDiagnostic[]
}

/** Block-level scan summary in Bitcoin transaction and input order. */
export interface BlockScanReport {
  readonly height: number
  readonly hash: string
  readonly totalTxs: number
  readonly selectedTxs: readonly TxScanReport[]
  readonly diagnostics: readonly (EnvelopeDiagnostic & { readonly txid: string; readonly txIndex: number })[]
}

/**
 * Scan every transaction and input in a Bitcoin block in Bitcoin order.
 * Malformed inputs are reported in `diagnostics` without suppressing later
 * framed Tacit envelopes in the same transaction.
 */
export function scanBlockEnvelopes(
  block: BitcoinBlock,
  scanner: TacitEnvelopeScanner = new TacitEnvelopeScanner(),
): BlockScanReport {
  const selectedTxs: TxScanReport[] = []
  const diagnostics: (EnvelopeDiagnostic & { readonly txid: string; readonly txIndex: number })[] = []
  const txs = block.tx ?? []

  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i]
    const txIndex = tx.tx_index ?? i
    const scan: EnvelopeScan = scanner.scan(tx)
    for (const diag of scan.diagnostics) {
      diagnostics.push({ ...diag, txid: tx.txid, txIndex })
    }
    if (isIndexable(scan)) {
      selectedTxs.push({
        txid: tx.txid,
        txIndex,
        observations: scan.observations,
        malformed: scan.malformed,
        diagnostics: scan.diagnostics,
      })
    }
  }

  return {
    height: block.height,
    hash: block.hash,
    totalTxs: block.nTx ?? txs.length,
    selectedTxs,
    diagnostics,
  }
}

/**
 * Stateless protocol-decoding facade in `dag-tacit/validator`, symmetric with
 * `DagTacitGenerator`/`DagTacitWalker` in `dag-tacit/indexer` and
 * `TacitValidator` here. Structural decoding only — never implies consensus
 * acceptance.
 */
export class TacitProtocol {
  readonly scanner: TacitEnvelopeScanner

  constructor(scanner: TacitEnvelopeScanner = new TacitEnvelopeScanner()) {
    this.scanner = scanner
  }

  scanTx(tx: BitcoinTx): EnvelopeScan {
    return this.scanner.scan(tx)
  }

  scanBlock(block: BitcoinBlock): BlockScanReport {
    return scanBlockEnvelopes(block, this.scanner)
  }

  decode(payload: Uint8Array, options?: Parameters<typeof decodeTacitOperation>[1]): TacitOperation | null {
    return decodeTacitOperation(payload, options)
  }

  projectBlock(archive: ProjectableBlock): TacitDagRecord[] {
    return projectTacitRecords(archive, this.scanner)
  }

  readonly describeOpcode = describeOpcode
  readonly deriveAssetId = deriveAssetId
  readonly assetOutputWire = assetOutputWire
  readonly outputCandidates = outputCandidates
  readonly tacitOutputCount = tacitOutputCount
  readonly candidateAssetAssociation = candidateAssetAssociation
}

export interface BlockCarVerification {
  readonly ok: boolean
  readonly height: number
  readonly blockCid: string
  readonly txCount: number
  readonly verifiedTxs: number
  readonly errors: readonly string[]
}

/** Result of verifying a consecutive chain of Block CARs. */
export interface CarChainVerification {
  readonly ok: boolean
  readonly blockCount: number
  readonly firstHeight: number | null
  readonly lastHeight: number | null
  readonly tipCid: string | null
  readonly errors: readonly string[]
}

/**
 * Edge-validator evidence summary for a decoded CAR block.
 * Explicitly distinguishes present Bitcoin evidence from absent/unknown fields
 * so edge wallets and validators never mistake legacy zeros for verified data.
 */
export interface EdgeEvidenceSummary {
  readonly height: number
  readonly blockCid: string
  readonly hasHeaderTuple: boolean
  readonly txCount: number
  readonly txsWithRawBytes: number
  readonly txsWithFee: number
  readonly txsWithMerkleProof: number
  readonly verifiedMerkleProofs: number
  readonly totalVins: number
  readonly vinsWithPrevout: number
  readonly recordCount: number
}

/** Complete output of inspecting a CAR archive for edge wallets and validators. */
export interface InspectedBlockCar {
  readonly archive: ArchivedBlock
  readonly records: readonly TacitDagRecord[]
  readonly evidence: EdgeEvidenceSummary
  readonly manifest: CidBlockManifest
}

export interface VerifyBlockCarOptions {
  /** Independent lowercase display txid -> wtxid values for this block. When supplied, every archived tx must match. */
  trustedWtxids?: ReadonlyMap<string, string>
  /** Verify 80-byte serialized Block.header double-SHA256 matches Block.hash (default: true). */
  verifyHeaderHash?: boolean
  /** Verify Block.header meets compact nBits PoW target for `network` (default: false). */
  verifyPow?: boolean
  /** Bitcoin network for PoW limit lookup when `verifyPow` is true (default: 'mainnet'). */
  network?: BitcoinNetwork
}


export interface ArchivedVin { node: VinEntry; witness: Uint8Array[] }
export interface ArchivedVout { node: VoutEntry }
export interface ArchivedTx { cid: CID; node: Tx; rawBytes: Uint8Array; vin: ArchivedVin[]; vout: ArchivedVout[] }
export interface ArchivedBlock { cid: CID; node: Block; header?: BitcoinHeaderEvidence; txs: ArchivedTx[] }
export interface ArchiveDecodeLimits { maxBytes?: number; maxEntries?: number; maxLinks?: number }

interface MerkleProofSummary {
  readonly txsWithMerkleProof: number
  readonly verifiedMerkleProofs: number
}

function merkleProofSummary(archive: ArchivedBlock): MerkleProofSummary {
  const merkleRootHex = archive.header?.merkle ? bytesToHex(archive.header.merkle) : null
  const headerNTx = archive.header?.nTx
  let txsWithMerkleProof = 0
  let verifiedMerkleProofs = 0
  for (const tx of archive.txs) {
    if (!Array.isArray(tx.node.merkleProof)) continue
    txsWithMerkleProof++
    if (merkleRootHex &&
        _verifyMerkleBranch(bytesToHex(tx.node.txid), tx.node.index, tx.node.merkleProof, merkleRootHex, headerNTx)) {
      verifiedMerkleProofs++
    }
  }
  return { txsWithMerkleProof, verifiedMerkleProofs }
}

function record(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Uint8Array || CID.asCID(value))
    throw new Error(`Invalid ${label}`)
  const obj = value as Record<string, unknown>
  if (Object.keys(obj).sort().join(',') !== keys.sort().join(',')) throw new Error(`Invalid ${label} fields`)
  return obj
}

function integer(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`Invalid ${label}`)
  return value
}

function uint32(value: unknown, label: string): number {
  return integer(value, label, 0xffffffff)
}

export function signedVersion(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff)
    throw new Error(`Invalid ${label}`)
  return value
}

function bytes(value: unknown, label: string, length?: number): Uint8Array {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) throw new Error(`Invalid ${label}`)
  return value
}

function cid(value: unknown, label: string): CID {
  const c = CID.asCID(value)
  if (!c || c.version !== 1 || c.code !== dagCbor.code || c.multihash.code !== SHA256_CODE || c.multihash.digest.length !== 32)
    throw new Error(`Invalid ${label} CID`)
  return c
}

function rawLeafCid(value: unknown, label: string): CID {
  const c = CID.asCID(value)
  if (!c || c.version !== 1 || c.code !== RAW_CODEC || c.multihash.code !== SHA256_CODE || c.multihash.digest.length !== 32)
    throw new Error(`Invalid ${label} CID`)
  return c
}

/** Decode a single block-root CAR. Parent is retained but not required to be embedded. */
export async function decodeArchiveCar(car: Uint8Array, limits: ArchiveDecodeLimits = {}): Promise<ArchivedBlock> {
  const maxBytes = limits.maxBytes ?? 256 * 1024 * 1024
  const maxEntries = limits.maxEntries ?? 100_000
  const maxLinks = limits.maxLinks ?? 100_000
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxEntries) || maxEntries <= 0 || !Number.isSafeInteger(maxLinks) || maxLinks <= 0)
    throw new RangeError('Invalid CAR decode limits')
  let traversedLinks = 0
  function links(value: unknown, label: string): CID[] {
    if (!Array.isArray(value)) throw new Error(`Invalid ${label} array`)
    if (value.length > maxLinks - traversedLinks) throw new Error('CAR link limit exceeded')
    traversedLinks += value.length
    return value.map((v, i) => cid(v, `${label}[${i}]`))
  }
  if (car.length > maxBytes) throw new Error('CAR byte limit exceeded')

  const reader = await CarReader.fromBytes(car)
  const rootCids = (await reader.getRoots()).map(root => root.toString())
  if (reader.version !== 1) throw new Error('Expected CARv1 archive')
  if (rootCids.length !== 1) throw new Error('Expected one block root')

  const blocks = new Map<string, unknown>()
  const rawBlocks = new Map<string, Uint8Array>()
  for await (const entry of reader.blocks()) {
    if (blocks.size + rawBlocks.size >= maxEntries) throw new Error('CAR entry limit exceeded')
    const c = entry.cid
    if (c.version !== 1 || c.multihash.code !== SHA256_CODE || c.multihash.digest.length !== 32)
      throw new Error('Invalid entry CID')
    const key = c.toString()
    const entryBytes = entry.bytes
    if (c.code === RAW_CODEC) {
      const canonical = encodeRawLeaf(entryBytes)
      if (!equals(sha256(entryBytes), c.multihash.digest) || !canonical.cid.equals(c) || entryBytes.length <= LARGE_WITNESS_LINK_BYTES)
        throw new Error(`Invalid CID digest: ${c}`)
      if (rawBlocks.has(key) || blocks.has(key)) throw new Error(`Duplicate CID: ${c}`)
      rawBlocks.set(key, entryBytes)
    } else if (c.code === dagCbor.code) {
      if (!equals(sha256(entryBytes), c.multihash.digest)) throw new Error(`Invalid CID digest: ${c}`)
      const decoded = dagCbor.decode(entryBytes)
      const canonical = encodeNode(decoded)
      if (!canonical.cid.equals(c) || !equals(canonical.bytes, entryBytes))
        throw new Error(`Invalid CID digest: ${c}`)
      if (blocks.has(key) || rawBlocks.has(key)) throw new Error(`Duplicate CID: ${c}`)
      blocks.set(key, decoded)
    } else {
      throw new Error(`Unsupported codec: ${c.code}`)
    }
  }

  const reachable = new Set<string>()
  function get(id: CID): unknown {
    cid(id, 'link')
    const value = blocks.get(id.toString())
    if (value === undefined) throw new Error(`Missing link: ${id}`)
    reachable.add(id.toString())
    return value
  }
  function getRaw(id: CID, label: string): Uint8Array {
    rawLeafCid(id, label)
    const value = rawBlocks.get(id.toString())
    if (value === undefined) throw new Error(`Missing raw link: ${id}`)
    reachable.add(id.toString())
    return value
  }

  const root = cid(CID.parse(rootCids[0]!), 'root')
  const rawBlock = get(root)
  const hasHeader = rawBlock !== null && typeof rawBlock === 'object' &&
    !Array.isArray(rawBlock) && 'header' in rawBlock
  const b = record(rawBlock,
    ['height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v',
      ...(hasHeader ? ['header'] : [])], 'Block')
  const txs = links(b.txs, 'txs')
  const node: Block = {
    height: integer(b.height, 'height'), hash: bytes(b.hash, 'hash', 32),
    parent: b.parent === null ? null : cid(b.parent, 'parent'),
    block: integer(b.block, 'block'), tx: integer(b.tx, 'tx'),
    time: integer(b.time, 'time'), txs,
    v: integer(b.v, 'v'),
  }
  if (b.header !== undefined) {
    const h = record(b.header, ['previous', 'merkle', 'bits', 'nonce', 'version', 'nTx'], 'Bitcoin header')
    node.header = {
      previous: bytes(h.previous, 'header.previous', 32),
      merkle: bytes(h.merkle, 'header.merkle', 32),
      bits: bytes(h.bits, 'header.bits', 4),
      nonce: integer(h.nonce, 'header.nonce'),
      version: signedVersion(h.version, 'Bitcoin header version'),
      nTx: integer(h.nTx, 'header.nTx'),
    } satisfies BitcoinHeaderEvidence
    if (node.header.nonce > 0xffffffff || node.header.nTx < node.tx)
      throw new Error('Invalid Bitcoin header counts')
  }
  if (node.v !== SCHEMA_VERSION || txs.length !== node.tx) throw new Error('Block transaction count mismatch')
  const archived: ArchivedTx[] = txs.map(txCid => {
    const rawTx = get(txCid)
    const extras = rawTx && typeof rawTx === 'object' && !Array.isArray(rawTx)
      ? ['wtxid', 'size', 'weight', 'merkleProof'].filter(key => key in rawTx) : []
    const t = record(rawTx, ['index', 'txid', 'fee', 'version', 'locktime', 'vin', 'vout', ...extras], 'Tx')
    if (!Array.isArray(t.vin)) throw new Error('Invalid Tx vin array')
    if (!Array.isArray(t.vout)) throw new Error('Invalid Tx vout array')
    const vin: ArchivedVin[] = t.vin.map((rawVin, vi) => {
      const v = record(rawVin, ['txid', 'vout', 'sequence', 'witness', 'sig', 'prevout'], `VinEntry[${vi}]`)
      let prevout: VinEntry['prevout'] = null
      if (v.prevout !== null) {
        const rawPrev = v.prevout
        const optional = rawPrev && typeof rawPrev === 'object' && !Array.isArray(rawPrev)
          ? ['height', 'generated'].filter(key => key in rawPrev) : []
        const p = record(rawPrev, ['value', 'script', ...optional], 'VinPrevout')
        prevout = { value: integer(p.value, 'prevout.value'), script: bytes(p.script, 'prevout.script') }
        if ('height' in p) prevout.height = integer(p.height, 'prevout.height')
        if ('generated' in p) {
          if (typeof p.generated !== 'boolean') throw new Error('Invalid prevout.generated')
          prevout.generated = p.generated
        }
      }
      if (!Array.isArray(v.witness)) throw new Error(`Invalid vin[${vi}].witness`)
      const witnessEntries: (Uint8Array | CID)[] = []
      const witnessResolved: Uint8Array[] = []
      for (let wi = 0; wi < v.witness.length; wi++) {
        const item = v.witness[wi]
        if (item instanceof Uint8Array) {
          witnessEntries.push(item)
          witnessResolved.push(item)
        } else {
          const wCid = rawLeafCid(item, `vin[${vi}].witness[${wi}]`)
          if (++traversedLinks > maxLinks) throw new Error('CAR link limit exceeded')
          witnessEntries.push(wCid)
          witnessResolved.push(getRaw(wCid, `vin[${vi}].witness[${wi}]`))
        }
      }
      const entry: VinEntry = {
        txid: bytes(v.txid, 'vin.txid', 32), vout: uint32(v.vout, 'vin.vout'),
        sequence: uint32(v.sequence, 'sequence'), witness: witnessEntries,
        sig: bytes(v.sig, 'sig'), prevout,
      }
      return { node: entry, witness: witnessResolved }
    })
    const vout: ArchivedVout[] = t.vout.map((rawVout, oi) => {
      const v = record(rawVout, ['pubkey', 'value'], `VoutEntry[${oi}]`)
      return { node: { pubkey: bytes(v.pubkey, 'pubkey'), value: integer(v.value, 'vout.value') } }
    })
    const tx: Tx = {
      index: integer(t.index, 'index'), txid: bytes(t.txid, 'txid', 32),
      fee: t.fee === null ? null : integer(t.fee, 'fee'), version: signedVersion(t.version, 'version'),
      locktime: uint32(t.locktime, 'locktime'),
      vin: vin.map(v => v.node),
      vout: vout.map(o => o.node),
    }
    if ('wtxid' in t) tx.wtxid = bytes(t.wtxid, 'wtxid', 32)
    if ('size' in t) tx.size = integer(t.size, 'size')
    if ('weight' in t) tx.weight = integer(t.weight, 'weight')
    if ('merkleProof' in t) {
      if (!Array.isArray(t.merkleProof)) throw new Error('Invalid Tx merkleProof')
      tx.merkleProof = t.merkleProof.map((h, i) => bytes(h, `merkleProof[${i}]`, 32))
    }
    const rawBytes = serializeBitcoinTx({
      version: tx.version,
      locktime: tx.locktime,
      vin: vin.map(v => ({
        txid: v.node.txid,
        vout: v.node.vout,
        sig: v.node.sig,
        sequence: v.node.sequence,
        witness: v.witness,
      })),
      vout: tx.vout,
    })
    return { cid: txCid, node: tx, rawBytes, vin, vout }
  })
  if (reachable.size !== blocks.size + rawBlocks.size) throw new Error('Unreachable CAR entry')
  return { cid: root, node, ...(node.header !== undefined ? { header: node.header } : {}), txs: archived }
}

/**
 * Re-encode already-decoded archival nodes without re-running any Tacit
 * validator. The stored root and every linked CID must match exactly.
 */
export function encodeArchiveCar(block: ArchivedBlock): Uint8Array {
  const txEntries: { cid: CID; bytes: Uint8Array }[] = []
  const rawEntries = new Map<string, { cid: CID; bytes: Uint8Array }>()
  let rootEntry: { cid: CID; bytes: Uint8Array } | null = null
  function add(value: unknown, expected: CID): { cid: CID; bytes: Uint8Array } {
    const encoded = encodeNode(value)
    if (!encoded.cid.equals(expected)) throw new Error(`Archival CID mismatch: ${expected}`)
    return encoded
  }
  function addRaw(data: Uint8Array, expected: CID): void {
    const key = expected.toString()
    if (rawEntries.has(key)) return
    const encoded = encodeRawLeaf(data)
    if (!encoded.cid.equals(expected)) throw new Error(`Archival raw CID mismatch: ${expected}`)
    rawEntries.set(key, { cid: encoded.cid, bytes: encoded.bytes })
  }
  for (const tx of block.txs) {
    for (const vin of tx.vin) {
      if (vin.witness.length !== vin.node.witness.length) throw new Error('Incomplete witness archive')
      for (let i = 0; i < vin.witness.length; i++) {
        const wCid = CID.asCID(vin.node.witness[i])
        if (wCid !== null) addRaw(vin.witness[i], wCid)
      }
    }
    txEntries.push(add(tx.node, tx.cid))
  }
  rootEntry = add(block.node, block.cid)
  // Canonical order: Block root, Tx nodes in Bitcoin order, then linked raw witness leaves.
  return assembleCarFile(block.cid, [rootEntry, ...txEntries, ...rawEntries.values()])
}

/**
 * Class facade for edge wallets and downstream validators.
 * Keeps all consensus/inclusion/preflight routines outside `DagTacitGenerator`.
 */
export class TacitValidator {
  readonly scanner: TacitEnvelopeScanner

  constructor(scanner: TacitEnvelopeScanner = new TacitEnvelopeScanner()) {
    this.scanner = scanner
  }

  readonly parseHeader = _parseBitcoinHeader
  readonly headerLinksToPrevious = _headerLinksToPrevious
  readonly verifyMerkleBranch = _verifyMerkleBranch
  readonly verifyRpcTransaction = _verifyRpcTransactionFields
  readonly traceBitcoinInclusion = _bitcoinInclusionTrace
  readonly checkCommitReveal = _checkTacitCommitReveal
  readonly classifyOpcode = _classifyOpcodeAcceptance
  readonly checkBn254Closure = _bn254ClosureDecision
  readonly extractOutputCandidates = outputCandidates
  readonly resolveAssetAssociation = candidateAssetAssociation
  readonly linkTransparentNotes = _linkTransparentNoteCandidates
  readonly preflightPoolSpend = _preflightBtcPoolSpend
  readonly preflightShieldHistory = _preflightShieldHistory
  readonly selectPoolCarriers = _selectPoolCarrierRecords
  readonly inspectPayload = _inspectOpcodePayload

  /**
   * Cryptographically verify a strict-source Block CAR using `DagTacitWalker`:
   * - Block CIDv1 integrity and `v === 1` header presence
   * - Exact BIP-144 reconstruction (`reconstructRawTx`), txid, and optional wtxid match
   * - Bitcoin Merkle inclusion proof against `Block.header.merkle`
   */
  verifyBlockCar(carBytes: Uint8Array, options: VerifyBlockCarOptions = {}): BlockCarVerification {
    const walker = DagTacitWalker.fromCar(carBytes)
    const blockCid = walker.roots[0]
    if (!blockCid) throw new Error('CAR has no root CID')

    const errors: string[] = []
    if (!walker.verifyCid(blockCid)) {
      errors.push(`Block root CID digest mismatch: ${blockCid}`)
    }
    const block = walker.getBlock(blockCid)
    if (!block.header) {
      errors.push(`Block #${block.height} is missing inline Bitcoin header evidence`)
    }
    if (block.tx !== block.txs.length) {
      errors.push(`Block #${block.height}: tx count ${block.tx} does not match txs.length (${block.txs.length})`)
    }
    const merkleRootHex = block.header ? bytesToHex(block.header.merkle) : null
    const headerNTx = block.header?.nTx

    if (block.header && (options.verifyHeaderHash !== false || options.verifyPow === true)) {
      const headerBytes = serializeBlockHeader({
        version: block.header.version,
        previousblockhash: bytesToHex(block.header.previous),
        merkleroot: bytesToHex(block.header.merkle),
        time: block.time,
        bits: bytesToHex(block.header.bits),
        nonce: block.header.nonce,
      })
      if (options.verifyHeaderHash !== false) {
        // hashDisplayHex gives the displayed double-SHA256 — identical to parseBitcoinHeader().hash
        // but does not decode compact bits, so non-mainnet headers never falsely throw.
        const headerHash = hashDisplayHex(headerBytes)
        if (headerHash !== bytesToHex(block.hash)) {
          errors.push(`Block #${block.height}: header hash ${headerHash} does not match Block.hash ${bytesToHex(block.hash)}`)
        }
      }
      if (options.verifyPow === true) {
        try {
          const parsed = _parseBitcoinHeader(headerBytes, _powLimitForNetwork(options.network ?? 'mainnet'))
          if (!parsed.meetsPowTarget) {
            errors.push(`Block #${block.height}: header hash ${parsed.hash} does not meet compact bits PoW target`)
          }
        } catch {
          errors.push(`Block #${block.height}: header evidence cannot satisfy compact bits for network ${options.network ?? 'mainnet'}`)
        }
      }
    }

    const reachableCids = new Set<string>([blockCid])
    let verifiedTxs = 0
    let prevTxIndex = -1
    for (let i = 0; i < block.txs.length; i++) {
      let txOk = true
      const txCid = block.txs[i]!
      const txCidStr = txCid.toString()
      reachableCids.add(txCidStr)
      if (!walker.verifyCid(txCid)) {
        errors.push(`Tx[${i}] CID digest mismatch: ${txCidStr}`)
        txOk = false
      }
      const tx = walker.getTx(txCid)
      for (let vi = 0; vi < tx.vin.length; vi++) {
        for (let wi = 0; wi < tx.vin[vi]!.witness.length; wi++) {
          const wCid = CID.asCID(tx.vin[vi]!.witness[wi])
          if (wCid !== null) reachableCids.add(wCid.toString())
          if (wCid !== null && !walker.verifyCid(wCid)) {
            errors.push(`Tx[${i}] vin[${vi}].witness[${wi}] raw CID digest mismatch: ${wCid.toString()}`)
            txOk = false
          }
        }
      }

      const txidHex = bytesToHex(tx.txid)
      if (tx.index <= prevTxIndex) {
        errors.push(`Tx[${i}] ${txidHex}: non-increasing tx.index ${tx.index} (prev ${prevTxIndex})`)
        txOk = false
      }
      prevTxIndex = tx.index
      const rawBip144 = walker.reconstructRawTx(tx)
      const stripped = serializeBitcoinTx({
        version: tx.version,
        locktime: tx.locktime,
        vin: tx.vin.map(v => ({ txid: v.txid, vout: v.vout, sig: v.sig, sequence: v.sequence, witness: [] })),
        vout: tx.vout,
      })
      const computedTxid = hashDisplayHex(stripped)
      if (computedTxid !== txidHex) {
        errors.push(`Tx[${i}] ${txidHex}: serialized txid ${computedTxid} does not match Tx.txid`)
        txOk = false
      }
      const computedWtxid = hashDisplayHex(rawBip144)
      if (options.trustedWtxids !== undefined && options.trustedWtxids.get(txidHex) !== computedWtxid) {
        errors.push(`Tx[${i}] ${txidHex}: trusted wtxid missing or mismatched`)
        txOk = false
      }
      if (tx.wtxid) {
        const wtxidHex = bytesToHex(tx.wtxid)
        if (computedWtxid !== wtxidHex) {
          errors.push(`Tx[${i}] ${txidHex}: serialized wtxid ${computedWtxid} does not match Tx.wtxid`)
          txOk = false
        }
      }

      if (!tx.merkleProof) {
        errors.push(`Tx[${i}] ${txidHex}: missing merkleProof`)
        txOk = false
      } else if (merkleRootHex && !_verifyMerkleBranch(txidHex, tx.index, tx.merkleProof, merkleRootHex, headerNTx)) {
        errors.push(`Tx[${i}] ${txidHex}: invalid Merkle inclusion proof at index ${tx.index}`)
        txOk = false
      }

      if (txOk) verifiedTxs++
    }

    const extraCids = walker.store.cids().filter(c => !reachableCids.has(c))
    if (extraCids.length > 0) {
      errors.push(`CAR contains ${extraCids.length} unreachable block(s): ${extraCids.slice(0, 3).join(', ')}`)
    }

    return {
      ok: errors.length === 0,
      height: block.height,
      blockCid,
      txCount: block.txs.length,
      verifiedTxs,
      errors,
    }
  }


  /**
   * Verify a consecutive sequence of Block CARs:
   * - Every CAR decodes and passes CIDv1 integrity checks
   * - `parent` CID of block `i` equals `blockCid` of block `i - 1`
   * - `height` strictly increases and `block` (tacitBlockIndex) increments by 1
   * - Every embedded `Tx.merkleProof` verifies against `Block.header.merkle`
   *
   * Offset segments (starting at a non-zero `block` index / non-null `parent`)
   * are accepted by default; pass `{ requireRooted: true }` to also enforce
   * `block[0].node.block === 0` and `block[0].node.parent === null`.
   */
  async verifyCarChain(
    carBytesList: readonly Uint8Array[],
    options: { requireRooted?: boolean } = {},
  ): Promise<CarChainVerification> {
    const errors: string[] = []
    if (carBytesList.length === 0) {
      return { ok: true, blockCount: 0, firstHeight: null, lastHeight: null, tipCid: null, errors }
    }

    let prevCid: string | null = null
    let prevHash: string | null = null
    let prevHeight = -1
    let prevTacitIndex = -1
    let firstHeight: number | null = null
    let lastHeight: number | null = null

    for (let i = 0; i < carBytesList.length; i++) {
      let archive: ArchivedBlock
      try {
        archive = await decodeArchiveCar(carBytesList[i])
      } catch (err) {
        errors.push(`block[${i}]: ${(err as Error).message}`)
        continue
      }
      const manifest = buildBlockManifest(archive)

      if (i === 0 && options.requireRooted) {
        if (archive.node.block !== 0) {
          errors.push(`block[0] (#${archive.node.height}): rooted chain must start at tacit index 0 (got ${archive.node.block})`)
        }
        if (manifest.parentCid !== null) {
          errors.push(`block[0] (#${archive.node.height}): rooted chain must have null parent (got ${manifest.parentCid})`)
        }
      }

      if (firstHeight === null) firstHeight = archive.node.height
      lastHeight = archive.node.height

      if (i > 0) {
        if (manifest.parentCid !== prevCid) {
          errors.push(`block[${i}] (#${archive.node.height}): parent CID mismatch (${manifest.parentCid} !== ${prevCid})`)
        }
        if (archive.node.height <= prevHeight) {
          errors.push(`block[${i}] (#${archive.node.height}): non-increasing height (prev #${prevHeight})`)
        }
        if (archive.node.height === prevHeight + 1 && archive.header && prevHash) {
          const headerPrev = bytesToHex(archive.header.previous)
          if (headerPrev !== prevHash) {
            errors.push(`block[${i}] (#${archive.node.height}): header.previous mismatch (${headerPrev} !== ${prevHash})`)
          }
        }
        if (archive.node.block !== prevTacitIndex + 1) {
          errors.push(`block[${i}] (#${archive.node.height}): non-consecutive tacit index (${archive.node.block} !== ${prevTacitIndex + 1})`)
        }
      }

      const { txsWithMerkleProof, verifiedMerkleProofs } = merkleProofSummary(archive)
      if (txsWithMerkleProof > 0 && verifiedMerkleProofs !== txsWithMerkleProof) {
        errors.push(`block[${i}] (#${archive.node.height}): ${txsWithMerkleProof - verifiedMerkleProofs} Merkle proof(s) failed verification`)
      }

      prevCid = manifest.blockCid
      prevHash = manifest.hash
      prevHeight = archive.node.height
      prevTacitIndex = archive.node.block
    }

    return {
      ok: errors.length === 0,
      blockCount: carBytesList.length,
      firstHeight,
      lastHeight,
      tipCid: prevCid,
      errors,
    }
  }

  /**
   * Scan every transaction and input in a Bitcoin block in Bitcoin order.
   * Delegates to `scanBlockEnvelopes` in the validator protocol surface.
   */
  scanBlock(block: BitcoinBlock): BlockScanReport {
    return scanBlockEnvelopes(block, this.scanner)
  }

  /**
   * Decode and CID-verify a Block CAR, project typed per-input Tacit records in
   * Bitcoin order, and summarize available Bitcoin evidence for edge validators.
   */
  async inspectCar(carBytes: Uint8Array): Promise<InspectedBlockCar> {
    const archive = await decodeArchiveCar(carBytes)
    const records = projectTacitRecords(archive, this.scanner)

    let txsWithRawBytes = 0
    let txsWithFee = 0
    const { txsWithMerkleProof, verifiedMerkleProofs } = merkleProofSummary(archive)
    let totalVins = 0
    let vinsWithPrevout = 0

    for (const tx of archive.txs) {
      if (tx.rawBytes && tx.rawBytes.length > 0) txsWithRawBytes++
      if (typeof tx.node.fee === 'number') txsWithFee++
      for (const vin of tx.vin) {
        totalVins++
        if (vin.node.prevout != null) {
          vinsWithPrevout++
        }
      }
    }

    const manifest = buildBlockManifest(archive)

    return {
      archive,
      records,
      evidence: {
        height: archive.node.height,
        blockCid: archive.cid.toString(),
        hasHeaderTuple: archive.header !== undefined,
        txCount: archive.txs.length,
        txsWithRawBytes,
        txsWithFee,
        txsWithMerkleProof,
        verifiedMerkleProofs,
        totalVins,
        vinsWithPrevout,
        recordCount: records.length,
      },
      manifest,
    }
  }
}
