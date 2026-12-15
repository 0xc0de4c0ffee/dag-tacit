import { CID } from 'multiformats/cid'
import { CarReader } from '@ipld/car'
import type { BitcoinBlock, BitcoinHeaderEvidence, Block, ProcessedBlock, Tx } from '../common/types.ts'
import { bytesToHex, cidDigestMatches } from '../common/codec.ts'
import { processBlock, type BlockSourceOptions } from './nodes.ts'
import { buildBlockCarFile } from './car.ts'

// Standalone indexer entry point (`dag-tacit/indexer`).
// Boundary rule: zero imports from the validator layer.
export * from '../common/codec.ts'
export * from './nodes.ts'
export * from './car.ts'
export * from './walker.ts'

/** Complete output of building a CAR archive from a Bitcoin block. */
export interface BuiltBlockCar {
  readonly rootCid: CID
  readonly carBytes: Uint8Array
  readonly processed: ProcessedBlock
}

/** JSON-serializable CIDv1 transaction entry for external indexers & APIs. */
export interface CidTxEntry {
  readonly txid: string
  readonly txIndex: number
  readonly txCid: string
  readonly hasMerkleProof: boolean
}

/**
 * Deterministic CIDv1 manifest for a Block CAR (Block -> Tx[]).
 */
export interface CidBlockManifest {
  readonly v: number
  readonly height: number
  readonly hash: string
  readonly blockCid: string
  readonly parentCid: string | null
  readonly merkleRoot: string | null
  readonly ipldBlockCount: number
  readonly txs: readonly CidTxEntry[]
}

/** Minimal decoded Block CAR shape needed for manifest construction. */
export interface BlockManifestTx {
  readonly cid: CID
  readonly node: Tx
  readonly rawBytes: Uint8Array
}

export interface BlockManifestBlock {
  readonly cid: CID
  readonly node: Block
  readonly header?: BitcoinHeaderEvidence
  readonly txs: ReadonlyArray<BlockManifestTx>
}

/** Build a deterministic, JSON-serializable CIDv1 manifest from a decoded Block CAR. */
export function buildBlockManifest(archive: BlockManifestBlock): CidBlockManifest {
  const txs: CidTxEntry[] = archive.txs.map(tx => ({
    txid: bytesToHex(tx.node.txid),
    txIndex: tx.node.index,
    txCid: tx.cid.toString(),
    hasMerkleProof: Array.isArray(tx.node.merkleProof),
  }))

  // Count unique stored IPLD blocks in the Block CAR: Block + Txs + any >64KB raw witness blocks
  const uniqueCids = new Set<string>([archive.cid.toString()])
  for (const tx of archive.txs) {
    uniqueCids.add(tx.cid.toString())
    for (const vin of tx.node.vin) {
      for (const item of vin.witness) {
        const c = CID.asCID(item)
        if (c !== null) uniqueCids.add(c.toString())
      }
    }
  }

  return {
    v: archive.node.v,
    height: archive.node.height,
    hash: bytesToHex(archive.node.hash),
    blockCid: archive.cid.toString(),
    parentCid: archive.node.parent ? archive.node.parent.toString() : null,
    merkleRoot: archive.header?.merkle ? bytesToHex(archive.header.merkle) : null,
    ipldBlockCount: uniqueCids.size,
    txs,
  }
}

/**
 * Standalone DAG-CBOR + CAR generator for Tacit on Bitcoin.
 * Stateless and deterministic: same block data produces identical CIDs.
 * Zero validator imports — selection uses the shared magic/envelope-start
 * prefilter from `src/common/`.
 */
export class DagTacitGenerator {
  /**
   * Minimal stateless entry point: only `prevBlockCid` + current `block` are
   * required to produce a self-verifying Block CAR with Merkle inclusion proofs
   * and O(1) carrier pointers. Source/PoW validation belongs to the validator layer.
   */
  fromBlock(
    block: BitcoinBlock,
    prevBlockCid: CID | null,
    tacitBlockIndex: number,
    allBlockTxids?: readonly string[],
  ): BuiltBlockCar | null {
    return this.buildBlockCar(block, tacitBlockIndex, prevBlockCid, {
      ...(allBlockTxids ? { allBlockTxids } : {}),
    })
  }

  /** Build deterministic DAG-CBOR nodes for a Tacit-bearing Bitcoin block. */
  buildBlock(
    block: BitcoinBlock,
    tacitBlockIndex: number,
    prevCid: CID | null,
    options: BlockSourceOptions = {},
  ): ProcessedBlock | null {
    return processBlock(block, tacitBlockIndex, prevCid, options)
  }

  /** Build a canonical CAR file for a Tacit-bearing Bitcoin block. */
  buildBlockCar(
    block: BitcoinBlock,
    tacitBlockIndex: number,
    prevCid: CID | null,
    options: BlockSourceOptions = {},
  ): BuiltBlockCar | null {
    const processed = this.buildBlock(block, tacitBlockIndex, prevCid, options)
    if (!processed) return null
    const carBytes = buildBlockCarFile(processed)
    return {
      rootCid: processed.blockCid,
      carBytes,
      processed,
    }
  }

  /** Build a deterministic, JSON-serializable CIDv1 manifest from a decoded Block CAR. */
  buildManifest(archive: BlockManifestBlock): CidBlockManifest {
    return buildBlockManifest(archive)
  }

  /**
   * Resolve a single raw DAG-CBOR block inside a CAR by its CIDv1 string.
   * Enables stateless CIDv1-addressable API/gateway lookups without a DB.
   */
  async getBlockByCid(carBytes: Uint8Array, cidString: string): Promise<Uint8Array | null> {
    const target = CID.parse(cidString)
    const reader = await CarReader.fromBytes(carBytes)
    const block = await reader.get(target)
    if (!block) return null
    // Content-addressed lookup must verify the requested CID digest before returning bytes.
    if (!cidDigestMatches(target, block.bytes)) {
      throw new Error(`CID digest mismatch for ${target}`)
    }
    return block.bytes
  }

}
