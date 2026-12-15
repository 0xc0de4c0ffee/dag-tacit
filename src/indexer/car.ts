import * as CarBufferWriter from '@ipld/car/buffer-writer'
import { CarBufferReader } from '@ipld/car/buffer-reader'
import { CID } from 'multiformats/cid'
import { varint as carVarint } from 'multiformats'
import { encodeNode } from '../common/codec.ts'
import { SCHEMA_VERSION, TACIT_GENESIS_HEIGHT } from '../common/config.ts'
import type { Block, BlockIndex, EncodedNode, ProcessedBlock, RangeRoot } from '../common/types.ts'

// ============================================================================
// CARv1 Low-Level Framing Helpers
// ============================================================================

export function encodeVarint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('varint value must be a non-negative safe integer')
  }
  const bytes = new Uint8Array(carVarint.encodingLength(value))
  return carVarint.encodeTo(value, bytes)
}

function writeCarBuffer(roots: CID[], blocks: readonly EncodedNode[]): Uint8Array {
  let byteLength = CarBufferWriter.headerLength({ roots })
  for (const block of blocks) byteLength += CarBufferWriter.blockLength(block)
  const writer = CarBufferWriter.createWriter(new ArrayBuffer(byteLength), { roots })
  for (const block of blocks) writer.write(block)
  return writer.close()
}

function decodeCarEntry(entry: Uint8Array): EncodedNode {
  const entryLen = readVarint(entry, 0)
  const entryEnd = entryLen.next + entryLen.value
  if (entryEnd !== entry.length) throw new RangeError('invalid CAR entry length')
  const version = readVarint(entry, entryLen.next)
  const codec = readVarint(entry, version.next)
  const hash = readVarint(entry, codec.next)
  const digest = readVarint(entry, hash.next)
  const cidEnd = digest.next + digest.value
  if (cidEnd > entryEnd) throw new RangeError('truncated CID in CAR entry')
  return {
    cid: CID.decode(entry.subarray(entryLen.next, cidEnd)),
    bytes: entry.subarray(cidEnd, entryEnd),
  }
}

export function createCarEntry(cid: CID, data: Uint8Array): Uint8Array {
  const headerSize = CarBufferWriter.headerLength({ roots: [] })
  return writeCarBuffer([], [{ cid, bytes: data }]).subarray(headerSize)
}

export function assembleCarFile(rootCid: CID, entries: readonly (Uint8Array | EncodedNode)[]): Uint8Array {
  return writeCarBuffer(
    [rootCid],
    entries.map(entry => entry instanceof Uint8Array ? decodeCarEntry(entry) : entry),
  )
}

export function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let decoded: [number, number]
  try {
    decoded = carVarint.decode(buf, pos)
  } catch {
    throw new RangeError('truncated varint')
  }
  const [value, length] = decoded
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('varint overflow')
  return { value, next: pos + length }
}

export interface CarEntryIndex { cid: string; offset: number; length: number }

interface ParsedCarV1 {
  roots: string[]
  entries: CarEntryIndex[]
}

/** Parse CARv1 with the official @ipld/car buffer reader and retain zero-copy payload offsets. */
function parseCar(carBytes: Uint8Array): ParsedCarV1 {
  if (!(carBytes instanceof Uint8Array) || carBytes.length === 0) throw new RangeError('Empty CARv1 buffer')
  const reader = CarBufferReader.fromBytes(carBytes)
  if (reader.version !== 1) throw new Error('Invalid CARv1 header')
  const roots = reader.getRoots().map((root, idx) => {
    const c = CID.asCID(root)
    if (!c) throw new Error(`Invalid CAR root CID at index ${idx}`)
    return c.toString()
  })
  const entries = reader.blocks().map((block): CarEntryIndex => {
    const parsedCid = CID.asCID(block.cid)
    if (!parsedCid) throw new Error('Invalid CAR entry CID')
    if (parsedCid.version !== 1) throw new RangeError(`unsupported CID version in CAR: ${parsedCid}`)
    const bytes = block.bytes
    if (bytes.buffer !== carBytes.buffer || bytes.byteOffset < carBytes.byteOffset ||
        bytes.byteOffset + bytes.byteLength > carBytes.byteOffset + carBytes.byteLength) {
      throw new RangeError('CAR entry payload is not a slice of the input buffer')
    }
    return {
      cid: parsedCid.toString(),
      offset: bytes.byteOffset - carBytes.byteOffset,
      length: bytes.byteLength,
    }
  })
  return { roots, entries }
}

/** Decode the CARv1 header's root CID list from bytes. */
export function readCarHeaderRoots(carBytes: Uint8Array): string[] {
  return parseCar(carBytes).roots
}

/**
 * Scan a CARv1 byte buffer and return the exact `{ offset, length }` byte slice
 * of every block's payload inside the CAR (enabling O(1) R2 HTTP range reads).
 * Backed by the synchronous `@ipld/car` `CarBufferReader`.
 */
export function indexCarEntries(car: Uint8Array): CarEntryIndex[] {
  return parseCar(car).entries
}

export function indexCarOffsets(car: Uint8Array): Map<string, { offset: number; length: number }> {
  return indexCarOffsetsFrom(car).offsets
}

/** Single-pass roots + offsets for the lazy walker and archive decoder. */
export function indexCarOffsetsAndRoots(car: Uint8Array): { roots: string[]; offsets: Map<string, { offset: number; length: number }> } {
  return indexCarOffsetsFrom(car)
}

function indexCarOffsetsFrom(car: Uint8Array): { roots: string[]; offsets: Map<string, { offset: number; length: number }> } {
  const parsed = parseCar(car)
  const offsets = new Map<string, { offset: number; length: number }>()
  for (const entry of parsed.entries) {
    if (offsets.has(entry.cid)) throw new Error(`Duplicate CID in CAR: ${entry.cid}`)
    offsets.set(entry.cid, { offset: entry.offset, length: entry.length })
  }
  return { roots: parsed.roots, offsets }
}

// ============================================================================
// CARv1 Builders (Per-Block CAR, Range Root, Block Index)
// ============================================================================

interface BlockIndexResult {
  cid: CID
  bytes: Uint8Array
  node: BlockIndex
}

interface RangeRootResult {
  cid: CID
  bytes: Uint8Array
  node: RangeRoot
}

/** Build the block index (SPEC Section 12). */
export function buildBlockIndex(blockIndex: Map<number, CID>): BlockIndexResult {
  const node: BlockIndex = {}
  for (let i = 0; i < blockIndex.size; i++) {
    const cid = blockIndex.get(i)
    if (!cid) throw new RangeError('Block index keys must be contiguous from zero')
    node[String(i)] = cid
  }
  const encoded = encodeNode(node)
  return { cid: encoded.cid, bytes: encoded.bytes, node }
}

/** Build the range root (SPEC Section 11). */
export function buildRangeRoot({
  genesisHeight,
  expectedGenesisHeight = TACIT_GENESIS_HEIGHT,
  fromHeight,
  toHeight,
  tacitBlockCount,
  tacitTxCount,
  blockIndexCid,
}: {
  genesisHeight: number
  /** Network genesis the chain is expected to start at (mainnet default 948242; 0 elsewhere). */
  expectedGenesisHeight?: number
  fromHeight: number
  toHeight: number
  tacitBlockCount: number
  tacitTxCount: number
  blockIndexCid: CID
}): RangeRootResult {
  const counts = [fromHeight, toHeight, tacitBlockCount, tacitTxCount]
  if (!Number.isSafeInteger(expectedGenesisHeight) || expectedGenesisHeight < 0 ||
    genesisHeight !== expectedGenesisHeight ||
    counts.some(value => !Number.isSafeInteger(value) || value < 0) ||
    fromHeight < genesisHeight || toHeight < fromHeight ||
    tacitBlockCount === 0 || tacitBlockCount > toHeight - fromHeight + 1 ||
    tacitTxCount < tacitBlockCount) {
    throw new RangeError('Invalid range root parameters')
  }
  const node: RangeRoot = {
    v: SCHEMA_VERSION,
    genesis: genesisHeight,
    from: fromHeight,
    to: toHeight,
    blocks: tacitBlockCount,
    tx: tacitTxCount,
    index: blockIndexCid,
  }
  const encoded = encodeNode(node)
  return { cid: encoded.cid, bytes: encoded.bytes, node }
}

function collectBlockEntries(
  blockCid: CID,
  blockBytes: Uint8Array,
  cids: ProcessedBlock['cids'],
  writtenCids = new Set<string>(),
): EncodedNode[] {
  const entries: EncodedNode[] = []
  const add = (cid: CID, bytes: Uint8Array): void => {
    const key = cid.toString()
    if (writtenCids.has(key)) return
    entries.push({ cid, bytes })
    writtenCids.add(key)
  }
  add(blockCid, blockBytes)
  // Canonical order: Block, then Tx nodes in Bitcoin order, then linked raw witness leaves.
  for (const [key, entry] of cids) if (key.startsWith('tx-')) add(entry.cid, entry.bytes)
  for (const [key, entry] of cids) if (key !== 'block' && !key.startsWith('tx-')) add(entry.cid, entry.bytes)
  return entries
}

export function buildBlockCarFile(processedBlock: ProcessedBlock): Uint8Array {
  const block = processedBlock.cids.get('block')!
  const entries = collectBlockEntries(block.cid, block.bytes, processedBlock.cids)
  return assembleCarFile(block.cid, entries)
}

/** Build a complete CAR file from processed blocks. */
export function buildCarFile(processedBlocks: ProcessedBlock[], options?: { genesisHeight?: number }): Uint8Array {
  const genesisHeight = options?.genesisHeight ?? TACIT_GENESIS_HEIGHT
  if (processedBlocks.length === 0) {
    throw new Error('No blocks to write to CAR')
  }

  const rebasedBlocks: (ProcessedBlock & { blockNode: Block })[] = []
  let prevBlockCid: CID | null = null
  let prevHeight = -1

  for (let i = 0; i < processedBlocks.length; i++) {
    const { cids } = processedBlocks[i]
    const blockEntry = cids.get('block')!
    if (!('node' in blockEntry)) throw new Error('block entry missing node')
    const original = blockEntry.node as Block
    if (!Number.isSafeInteger(original.height) || original.height < genesisHeight || original.height <= prevHeight)
      throw new RangeError('Processed blocks must have strictly increasing Bitcoin heights from genesis')
    const node: Block = {
      ...original,
      block: i,
      parent: prevBlockCid ?? null,
    }
    const { cid, bytes } = encodeNode(node)
    rebasedBlocks.push({ ...processedBlocks[i], blockCid: cid, blockBytes: bytes, blockNode: node })
    prevBlockCid = cid
    prevHeight = original.height
  }

  const blockIndex = new Map<number, CID>()
  let tacitTxCount = 0
  let fromHeight = Infinity
  let toHeight = 0

  for (let i = 0; i < rebasedBlocks.length; i++) {
    const { blockCid, blockNode } = rebasedBlocks[i]
    blockIndex.set(i, blockCid)
    tacitTxCount += blockNode.tx
    const height = blockNode.height
    fromHeight = Math.min(fromHeight, height)
    toHeight = Math.max(toHeight, height)
  }

  const { cid: indexCid, bytes: indexBytes } = buildBlockIndex(blockIndex)
  const { cid: rootCid, bytes: rootBytes } = buildRangeRoot({
    genesisHeight,
    expectedGenesisHeight: genesisHeight,
    fromHeight,
    toHeight,
    tacitBlockCount: processedBlocks.length,
    tacitTxCount,
    blockIndexCid: indexCid,
  })

  const writtenCids = new Set<string>()
  const entries: EncodedNode[] = []

  entries.push({ cid: rootCid, bytes: rootBytes })
  writtenCids.add(rootCid.toString())

  entries.push({ cid: indexCid, bytes: indexBytes })
  writtenCids.add(indexCid.toString())

  for (const { blockCid, blockBytes, cids } of rebasedBlocks) {
    entries.push(...collectBlockEntries(blockCid, blockBytes, cids, writtenCids))
  }

  return assembleCarFile(rootCid, entries)
}
