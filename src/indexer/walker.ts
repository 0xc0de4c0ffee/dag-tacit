import { CID } from 'multiformats/cid'
import * as dagCbor from '@ipld/dag-cbor'
import { DAG_CBOR_CODE, RAW_CODEC, SCHEMA_VERSION } from '../common/config.ts'
import { indexCarOffsetsAndRoots } from './car.ts'
import { cidDigestMatches, serializeBitcoinTx } from '../common/codec.ts'
import type { Block, BlockIndex, Link, RangeRoot, Tx, VinEntry } from '../common/types.ts'

/** Minimal synchronous byte-indexed store for CARv1 or in-memory IPLD blocks. */
export interface BlockStore {
  get(cid: string): Uint8Array | undefined
  has(cid: string): boolean
  cids(): string[]
}

class CarSliceBlockStore implements BlockStore {
  private readonly carBytes: Uint8Array
  private readonly offsets: Map<string, { offset: number; length: number }>

  constructor(carBytes: Uint8Array, offsets: Map<string, { offset: number; length: number }>) {
    this.carBytes = carBytes
    this.offsets = offsets
  }

  get(cid: string): Uint8Array | undefined {
    const slice = this.offsets.get(cid)
    if (!slice) return undefined
    return this.carBytes.subarray(slice.offset, slice.offset + slice.length)
  }

  has(cid: string): boolean {
    return this.offsets.has(cid)
  }

  cids(): string[] {
    return [...this.offsets.keys()]
  }
}

class MapBlockStore implements BlockStore {
  private readonly blocks: Map<string, Uint8Array>

  constructor(blocks: Map<string, Uint8Array>) {
    this.blocks = blocks
  }

  get(cid: string): Uint8Array | undefined {
    return this.blocks.get(cid)
  }

  has(cid: string): boolean {
    return this.blocks.has(cid)
  }

  cids(): string[] {
    return [...this.blocks.keys()]
  }
}

function toCidString(cid: string | CID): string {
  return typeof cid === 'string' ? cid : cid.toString()
}

/**
 * Lazy, zero-copy typed DAG-CBOR walker for the dag-tacit 2-level schema
 * (`Block -> Tx[]`, inline `header`/`vin`/`vout`/`merkleProof`, `> 64 KB` raw `0x55` witness links).
 */
export class DagTacitWalker {
  readonly store: BlockStore
  readonly roots: string[]
  private readonly cache = new Map<string, unknown>()

  constructor(store: BlockStore, roots: string[] = []) {
    this.store = store
    this.roots = [...roots]
  }

  /** Build a zero-copy lazy walker over a CARv1 buffer using O(N) byte-offset indexing. */
  static fromCar(carBytes: Uint8Array): DagTacitWalker {
    const { roots, offsets } = indexCarOffsetsAndRoots(carBytes)
    return new DagTacitWalker(new CarSliceBlockStore(carBytes, offsets), roots)
  }

  /** Build a walker over an in-memory map of `cidString -> blockBytes`. */
  static fromMap(blocks: Map<string, Uint8Array>, roots: string[] = []): DagTacitWalker {
    return new DagTacitWalker(new MapBlockStore(blocks), roots)
  }

  /** Return raw stored bytes for a CIDv1 without decoding DAG-CBOR. */
  getRawBlock(cid: string | CID): Uint8Array | undefined {
    const parsed = typeof cid === 'string' ? CID.parse(cid) : cid
    const bytes = this.store.get(parsed.toString())
    if (bytes && ((parsed.code !== DAG_CBOR_CODE && parsed.code !== RAW_CODEC) || !cidDigestMatches(parsed, bytes))) {
      throw new Error(`CID digest mismatch or unsupported codec: ${parsed}`)
    }
    return bytes
  }

  /** Verify SHA-256 multihash integrity of a stored DAG-CBOR (`0x71`) or raw (`0x55`) block. */
  verifyCid(cid: string | CID): boolean {
    const parsed = typeof cid === 'string' ? CID.parse(cid) : CID.asCID(cid)
    if (!parsed || (parsed.code !== DAG_CBOR_CODE && parsed.code !== RAW_CODEC)) return false
    const bytes = this.store.get(parsed.toString())
    return bytes !== undefined && cidDigestMatches(parsed, bytes)
  }

  private resolveRootCid(cid?: string | CID): string {
    if (cid !== undefined) return toCidString(cid)
    if (this.roots.length === 0) throw new Error('No root CID available in walker')
    return this.roots[0]!
  }

  private decodeCbor(cid: string | CID): unknown {
    const key = toCidString(cid)
    if (this.cache.has(key)) return this.cache.get(key)
    const parsed = CID.parse(key)
    if (parsed.code !== DAG_CBOR_CODE) throw new Error(`Expected DAG-CBOR CID: ${key}`)
    const bytes = this.getRawBlock(parsed)
    if (!bytes) throw new Error(`Missing block for CID: ${key}`)
    const decoded = dagCbor.decode(bytes)
    this.cache.set(key, decoded)
    return decoded
  }

  /** Decode and validate a `Block` node (defaults to `roots[0]`). */
  getBlock(cid?: string | CID): Block {
    const target = this.resolveRootCid(cid)
    const decoded = this.decodeCbor(target)
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error(`Invalid Block node for CID: ${target}`)
    }
    const block = decoded as Block
    if (block.v !== SCHEMA_VERSION || !Array.isArray(block.txs)) {
      throw new Error(`Invalid Block schema version or txs array for CID: ${target}`)
    }
    return block
  }

  /** Decode a `Tx` node by its CID. */
  getTx(cid: string | CID): Tx {
    const key = toCidString(cid)
    const decoded = this.decodeCbor(key)
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error(`Invalid Tx node for CID: ${key}`)
    }
    const tx = decoded as Tx
    if (!Array.isArray(tx.vin) || !Array.isArray(tx.vout) || !(tx.txid instanceof Uint8Array)) {
      throw new Error(`Malformed Tx fields for CID: ${key}`)
    }
    return tx
  }

  /** Perform a 1-hop `Block.txs[index]` lookup and decode the `Tx` node. */
  getTxAt(blockCid: string | CID | undefined, index: number): Tx {
    const block = this.getBlock(blockCid)
    if (!Number.isInteger(index) || index < 0 || index >= block.txs.length) {
      throw new RangeError(`Tx index out of range: ${index}`)
    }
    return this.getTx(block.txs[index]!)
  }

  /** Resolve a single witness item (returns inline bytes or reads the linked `raw 0x55` CIDv1 leaf). */
  resolveWitnessItem(item: Uint8Array | Link): Uint8Array {
    if (item instanceof Uint8Array) return item
    const linkCid = CID.asCID(item)
    if (!linkCid || linkCid.code !== RAW_CODEC) {
      throw new Error(`Invalid witness item link CID: ${String(item)}`)
    }
    const bytes = this.getRawBlock(linkCid)
    if (!bytes) throw new Error(`Missing raw witness leaf in store: ${linkCid.toString()}`)
    return bytes
  }

  /** Return a shallow-cloned `Tx` with all `> 64 KB` witness links resolved to `Uint8Array`. */
  rehydrateTx(tx: Tx): Tx {
    const vin: VinEntry[] = tx.vin.map(entry => ({
      ...entry,
      witness: entry.witness.map(item => this.resolveWitnessItem(item)),
    }))
    return { ...tx, vin }
  }

  /** Rehydrate any linked witness leaves and reconstruct exact BIP-144 raw Bitcoin tx bytes. */
  reconstructRawTx(tx: Tx): Uint8Array {
    const rehydrated = this.rehydrateTx(tx)
    return serializeBitcoinTx({
      version: rehydrated.version,
      locktime: rehydrated.locktime,
      vin: rehydrated.vin.map(v => ({
        txid: v.txid,
        vout: v.vout,
        sig: v.sig,
        sequence: v.sequence,
        witness: v.witness as Uint8Array[],
      })),
      vout: rehydrated.vout,
    })
  }

  /**
   * Traverse an IPLD path starting from `rootCid` (defaults to `roots[0]`).
   * Automatically follows DAG-CBOR links and resolves `raw (0x55)` witness leaves.
   */
  resolvePath(path: string, rootCid?: string | CID): unknown {
    const target = this.resolveRootCid(rootCid)
    const clean = path.replace(/^\/+|\/+$/g, '')
    let current: unknown = this.decodeCbor(target)
    if (!clean) return current

    const segments = clean.split('/')
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const linkCid = CID.asCID(current)
      if (linkCid) {
        if (linkCid.code === RAW_CODEC) {
          throw new Error(`Cannot traverse inside raw leaf at segment "${seg}"`)
        }
        current = this.decodeCbor(linkCid)
      }

      if (Array.isArray(current)) {
        const idx = Number(seg)
        if (!Number.isInteger(idx) || idx < 0 || idx >= current.length || String(idx) !== seg) {
          throw new RangeError(`Path segment "${seg}" out of bounds`)
        }
        current = current[idx]
      } else if (current && typeof current === 'object' && !(current instanceof Uint8Array)) {
        const obj = current as Record<string, unknown>
        if (!Object.prototype.hasOwnProperty.call(obj, seg)) {
          throw new Error(`Path segment "${seg}" not found`)
        }
        current = obj[seg]
      } else {
        throw new Error(`Cannot traverse non-container at segment "${seg}"`)
      }
    }

    const terminalCid = CID.asCID(current)
    if (terminalCid) {
      if (terminalCid.code === RAW_CODEC) {
        return this.resolveWitnessItem(terminalCid)
      }
      if (this.store.has(terminalCid.toString())) {
        return this.decodeCbor(terminalCid)
      }
    }
    return current
  }

  /**
   * Follow `Block.parent` links backwards from `tipCid` (defaults to `roots[0]`)
   * until `null` or an unavailable parent, returning blocks in tip-to-ancestor order.
   */
  walkChain(tipCid?: string | CID): Block[] {
    const chain: Block[] = []
    const visited = new Set<string>()
    let cursor: string | null = this.resolveRootCid(tipCid)

    while (cursor !== null) {
      if (visited.has(cursor)) {
        throw new Error(`Cycle detected in block chain at CID: ${cursor}`)
      }
      if (!this.store.has(cursor)) break
      visited.add(cursor)
      const block = this.getBlock(cursor)
      chain.push(block)
      cursor = block.parent ? block.parent.toString() : null
    }
    return chain
  }

  /** Decode a `RangeRoot` and walk its `BlockIndex` entries in ascending Tacit block order. */
  walkRange(rangeRootCid?: string | CID): Block[] {
    const target = this.resolveRootCid(rangeRootCid)
    const rangeRoot = this.decodeCbor(target) as RangeRoot
    if (!rangeRoot || typeof rangeRoot !== 'object' || rangeRoot.v !== SCHEMA_VERSION || !CID.asCID(rangeRoot.index)) {
      throw new Error(`Invalid RangeRoot node for CID: ${target}`)
    }
    const blockIndex = this.decodeCbor(rangeRoot.index) as BlockIndex
    if (!blockIndex || typeof blockIndex !== 'object' || Array.isArray(blockIndex)) {
      throw new Error(`Invalid BlockIndex node for CID: ${rangeRoot.index.toString()}`)
    }
    const rawKeys = Object.keys(blockIndex)
    if (rawKeys.length === 0) throw new Error('RangeRoot BlockIndex has no entries')
    if (rawKeys.some(key => !/^(?:0|[1-9][0-9]*)$/.test(key))) {
      throw new Error('BlockIndex keys must be canonical decimal integers')
    }
    const keys = rawKeys.sort((a, b) => Number(a) - Number(b))
    const blocks: Block[] = []
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      if (key !== String(i)) throw new Error(`BlockIndex keys must be contiguous from "0" (got "${key}")`)
      const blockCid = CID.asCID(blockIndex[key])
      if (!blockCid) throw new Error(`Invalid BlockIndex link at key "${key}"`)
      blocks.push(this.getBlock(blockCid))
    }
    return blocks
  }
}
