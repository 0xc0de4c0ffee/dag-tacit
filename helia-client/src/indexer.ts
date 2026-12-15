import * as dagCbor from '@ipld/dag-cbor'
import { equals } from 'multiformats/bytes'
import { CID } from 'multiformats/cid'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildBlockCarFile,
  processBlock,
  type BlockSourceOptions,
} from '../../src/indexer/index.ts'
import type { BitcoinBlock, Block, ProcessedBlock } from '../../src/common/index.ts'
import type { OfflineHeliaClient } from './client.ts'

type IndexerPrevCid = Parameters<typeof processBlock>[2]

export interface CidParityResult {
  ok: boolean
  checkedEntries: number
  checkedBytes: number
  expectedBlockCid: string
}

export interface HeliaIndexOptions extends BlockSourceOptions {
  /** Verify every Helia-stored block bytes/CID against processBlock(). Default: true. */
  verifyParity?: boolean
}

export interface HeliaIndexedBlock {
  height: number
  hash: string
  blockCid: CID
  blockNode: Block
  txCids: CID[]
  cids: Map<string, CID>
  tacitTxCount: number
  parity?: CidParityResult
}

export interface HeliaChainIndexOptions extends HeliaIndexOptions {
  startIndex?: number
  prevBlockCid?: CID | null
}

function toLocalCid(cid: { toString(): string }): CID {
  return CID.parse(cid.toString())
}

async function assertStoredBlockNode(
  client: OfflineHeliaClient,
  blockCid: CID,
  expected: ProcessedBlock,
): Promise<Block> {
  const stored = await client.getDagCbor<Block>(blockCid)
  // The read-back DAG-CBOR object must canonically re-encode to the exact bytes
  // produced by src/indexer/processBlock().
  if (!equals(dagCbor.encode(stored), expected.blockBytes)) {
    throw new Error(`Helia stored Block node differs from canonical bytes for ${blockCid.toString()}`)
  }
  return stored
}

async function assertCidParity(
  client: OfflineHeliaClient,
  height: number,
  expected: ProcessedBlock,
  actualCids: Map<string, CID>,
): Promise<CidParityResult> {
  const mismatches: string[] = []
  let checkedBytes = 0
  const actualKeys = new Set(actualCids.keys())
  for (const [key, entry] of expected.cids) {
    const actualCid = actualCids.get(key)
    actualKeys.delete(key)
    if (!actualCid) {
      mismatches.push(`${key}: missing ${entry.cid.toString()}`)
      continue
    }
    if (actualCid.toString() !== entry.cid.toString()) {
      mismatches.push(`${key}: expected ${entry.cid.toString()}, got ${actualCid.toString()}`)
      continue
    }
    const stored = await client.getBlockBytes(actualCid)
    checkedBytes += stored.length
    if (!equals(stored, entry.bytes)) {
      mismatches.push(`${key}: stored bytes differ for ${entry.cid.toString()}`)
    }
  }
  for (const key of actualKeys) {
    mismatches.push(`${key}: unexpected CID ${actualCids.get(key)?.toString()}`)
  }
  if (mismatches.length) {
    throw new Error(`Helia/indexer CID parity failed at #${height}: ${mismatches.join('; ')}`)
  }
  return {
    ok: true,
    checkedEntries: expected.cids.size,
    checkedBytes,
    expectedBlockCid: expected.blockCid.toString(),
  }
}

/**
 * Thin Helia persistence layer over the canonical `src/indexer` builders:
 * `processBlock()` produces the `Block -> Tx[]` nodes, `buildBlockCarFile()`
 * serializes them, `client.importCar()` writes the archive into FsBlockstore,
 * and `client.getDagCbor()` proves the stored root decodes to identical bytes.
 */
export async function indexBlockWithHelia(
  client: OfflineHeliaClient,
  block: BitcoinBlock,
  tacitBlockIndex: number,
  prevBlockCid: CID | null,
  options: HeliaIndexOptions = {},
): Promise<HeliaIndexedBlock | null> {
  const processed = processBlock(
    block,
    tacitBlockIndex,
    prevBlockCid as unknown as IndexerPrevCid,
    options,
  )
  if (!processed) return null

  const canonicalCar = buildBlockCarFile(processed)
  const importedRoots = await client.importCar(canonicalCar)
  if (importedRoots.length !== 1 || importedRoots[0]!.toString() !== processed.blockCid.toString()) {
    throw new Error(
      `Unexpected imported CAR roots for #${block.height}: ${importedRoots.map(cid => cid.toString()).join(', ')}`,
    )
  }

  const blockCid = importedRoots[0]!
  const blockNode = await assertStoredBlockNode(client, blockCid, processed)
  const cids = new Map<string, CID>()
  for (const [key, entry] of processed.cids) {
    cids.set(key, toLocalCid(entry.cid))
  }
  const txCids = blockNode.txs.map(toLocalCid)

  const parity = options.verifyParity === false
    ? undefined
    : await assertCidParity(client, block.height, processed, cids)

  return {
    height: block.height,
    hash: block.hash,
    blockCid,
    blockNode,
    txCids,
    cids,
    tacitTxCount: processed.tacitTxCount,
    ...(parity ? { parity } : {}),
  }
}

/** Index a height-ordered sequence, carrying `Block.parent` through Tacit-bearing blocks only. */
export async function indexBlocksWithHelia(
  client: OfflineHeliaClient,
  blocks: readonly BitcoinBlock[],
  options: HeliaChainIndexOptions = {},
): Promise<HeliaIndexedBlock[]> {
  const results: HeliaIndexedBlock[] = []
  let tacitBlockIndex = options.startIndex ?? 0
  let prevBlockCid = options.prevBlockCid ?? null
  if (!Number.isSafeInteger(tacitBlockIndex) || tacitBlockIndex < 0) {
    throw new RangeError(`Invalid startIndex: ${tacitBlockIndex}`)
  }

  for (const block of blocks) {
    const result = await indexBlockWithHelia(client, block, tacitBlockIndex, prevBlockCid, options)
    if (!result) continue
    results.push(result)
    prevBlockCid = result.blockCid
    tacitBlockIndex++
  }
  return results
}

/** Load a Bitcoin Core getblock-shaped JSON fixture. */
export function loadBlockFromFile(path: string): BitcoinBlock {
  return JSON.parse(readFileSync(path, 'utf8')) as BitcoinBlock
}

/** Load a contiguous fixture sequence, stopping at the first missing height. */
export function loadFixtureBlockRange(fixtureDir: string, fromHeight: number, count: number): BitcoinBlock[] {
  const blocks: BitcoinBlock[] = []
  for (let height = fromHeight; blocks.length < count; height++) {
    const path = resolve(fixtureDir, `block-${height}.json`)
    if (!existsSync(path)) break
    blocks.push(loadBlockFromFile(path))
  }
  return blocks
}
