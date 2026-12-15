import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { CarReader } from '@ipld/car'
import { TacitEnvelopeScanner, txHasTacitEnvelopeStart } from '../src/validator/envelope.ts'
import { processBlock, buildVinEntry, buildVoutEntry } from '../src/indexer/index.ts'
import { buildBlockCarFile, buildCarFile, buildBlockIndex, buildRangeRoot } from '../src/indexer/car.ts'
import { hexToBytes } from '../src/indexer/index.ts'
import type { BitcoinBlock, ProcessedBlock } from '../src/common/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = resolve(__dirname, 'fixtures')
const BLOCK_COUNT = 25
const GENESIS = 948242

// ---------------------------------------------------------------------------
// Cached verbosity-2 genesis fixtures (checked in; no network or mutation)
// ---------------------------------------------------------------------------
const AVAILABLE: number[] = []
for (let i = 0; i < BLOCK_COUNT; i++) {
  const height = GENESIS + i
  if (existsSync(resolve(FIXTURE_DIR, `block-${height}.json`))) AVAILABLE.push(height)
}

function loadBlock(height: number): BitcoinBlock {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, `block-${height}.json`), 'utf8')) as BitcoinBlock
}

// Pre-process all blocks once for reuse across tests. Only Tacit-bearing blocks
// advance the tacit block index, matching the archive chain contract.
const ALL_BLOCKS: BitcoinBlock[] = []
const ALL_PROCESSED: (ProcessedBlock | null)[] = []
let tacitBlockIndex = 0
let lastBlockCid: CID | null = null
for (let i = 0; i < AVAILABLE.length; i++) {
  const block = loadBlock(GENESIS + i)
  ALL_BLOCKS.push(block)
  const result = processBlock(block, tacitBlockIndex, lastBlockCid)
  ALL_PROCESSED.push(result)
  if (result) {
    lastBlockCid = result.blockCid
    tacitBlockIndex++
  }
}
const VALID_PROCESSED = ALL_PROCESSED.filter((p): p is ProcessedBlock => p !== null)
const VALID_COUNT = VALID_PROCESSED.length

// Schema root: deterministic for the fixture's exact transaction/witness bytes.
test('cached verbosity-2 genesis fixture root is deterministic', () => {
  expect(ALL_PROCESSED[0]?.blockCid.toString()).toBe('bafyreiefctxbq22l4kl4qg27dfdoaoelc2uxuxccmuhfputl7hkmzcnn6q')
})

// ---------------------------------------------------------------------------
// Meta test — confirms fixture readiness
// ---------------------------------------------------------------------------
describe('fixture availability', () => {
  test('all 25 genesis blocks present', () => {
    expect(AVAILABLE).toHaveLength(BLOCK_COUNT)
  })
})

// ---------------------------------------------------------------------------
// Envelope detection — loop all 25 blocks
// ---------------------------------------------------------------------------
describe('envelope across 25 blocks', () => {
  const scanner = new TacitEnvelopeScanner()
  for (let i = 0; i < BLOCK_COUNT; i++) {
    const height = GENESIS + i
    const block = ALL_BLOCKS[i]
    test(`#${height} — detects tacit txs`, () => {
      for (const tx of block.tx) {
        if (!txHasTacitEnvelopeStart(tx)) continue
        const scan = scanner.scan(tx)
        expect(scan.observations.length + scan.malformed.length).toBeGreaterThan(0)
        for (const observation of scan.observations) {
          expect(observation.opcodeByte).toBeGreaterThanOrEqual(0)
          expect(observation.opcodeByte).toBeLessThanOrEqual(0xff)
        }
      }
    })
  }
})

// ---------------------------------------------------------------------------
// Node builders — loop all 25 blocks
// ---------------------------------------------------------------------------
describe('nodes across 25 blocks', () => {
  for (let i = 0; i < BLOCK_COUNT; i++) {
    const height = GENESIS + i
    test(`#${height} — processBlock returns valid structure`, () => {
      const result = ALL_PROCESSED[i]
      if (!result) {
        // Block had zero tacit txs — that's valid
        expect(result).toBeNull()
        return
      }
      expect(result.tacitTxCount).toBeGreaterThan(0)

      const blockEntry = result.cids.get('block')!
      expect('node' in blockEntry).toBe(true)
      if ('node' in blockEntry) {
        expect(Object.keys(blockEntry.node as object)).toEqual([
          'height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v'
        ])
      }

      // Verify prev linkage except genesis
      const blockNode = (result.cids.get('block')! as { node: Record<string, unknown> }).node
      if (height === GENESIS) {
        expect(blockNode.parent).toBeNull()
      } else {
        expect(blockNode.parent).toBeInstanceOf(CID)
      }
    })
  }

  test('genesis block — buildVinEntry on real tacit vin', () => {
    const block = ALL_BLOCKS[0]
    const tx = block.tx.find(t => t.vin?.[0]?.txinwitness && t.vin[0].txinwitness.length > 1)
    expect(tx).toBeDefined()
    const vin = tx!.vin[0]
    const witnessItems = vin.txinwitness!.map(w => hexToBytes(w))
    const node = buildVinEntry(vin, witnessItems)
    expect(Object.keys(node)).toEqual(['txid', 'vout', 'sequence', 'witness', 'sig', 'prevout'])
    expect(node.prevout).toBeNull()
    expect(node.txid).toBeInstanceOf(Uint8Array)
    expect(node.witness).toEqual(witnessItems)
    expect(node.witness.every(item => item instanceof Uint8Array)).toBe(true)
  })

  test('genesis block — buildVoutEntry on real vout', () => {
    const vout = ALL_BLOCKS[0].tx[0].vout[0]
    const node = buildVoutEntry(vout)
    expect(Object.keys(node)).toEqual(['pubkey', 'value'])
    expect(node.pubkey).toBeInstanceOf(Uint8Array)
    expect(node.value).toBeGreaterThanOrEqual(0)
  })
})

// ---------------------------------------------------------------------------
// CAR creation — loop all 25 blocks
// ---------------------------------------------------------------------------
describe('car across 25 blocks', () => {
  for (let i = 0; i < BLOCK_COUNT; i++) {
    const height = GENESIS + i
    test(`#${height} — buildBlockCarFile produces valid CAR`, async () => {
      const result = ALL_PROCESSED[i]
      if (!result) {
        expect(result).toBeNull()
        return
      }
      const car = buildBlockCarFile(result)
      expect(car.length).toBeGreaterThan(0)

      const reader = await CarReader.fromBytes(car)
      const roots = await reader.getRoots()
      expect(roots).toHaveLength(1)

      const rootBlock = await reader.get(roots[0])
      expect(rootBlock).toBeDefined()
      const decoded = dagCbor.decode(rootBlock!.bytes) as Record<string, unknown>
      expect(decoded.height).toBe(height)
    })
  }

  test('full valid-block range CAR', async () => {
    const car = buildCarFile(VALID_PROCESSED)
    expect(car.length).toBeGreaterThan(0)

    const reader = await CarReader.fromBytes(car)
    const roots = await reader.getRoots()
    expect(roots).toHaveLength(1)

    const rootBlock = await reader.get(roots[0])
    expect(rootBlock).toBeDefined()
    const root = dagCbor.decode(rootBlock!.bytes) as Record<string, unknown>
    expect(root.v).toBe(1)
    expect(root.blocks).toBe(VALID_COUNT)
    expect(root.genesis).toBe(GENESIS)
  })

  test('blockIndex uses decimal string keys for valid blocks', () => {
    const indexMap = new Map<number, CID>()
    for (let i = 0; i < VALID_COUNT; i++) {
      indexMap.set(i, VALID_PROCESSED[i].blockCid)
    }
    const idx = buildBlockIndex(indexMap)
    const decoded = dagCbor.decode(idx.bytes) as Record<string, CID>
    expect(Object.keys(decoded)).toHaveLength(VALID_COUNT)
    for (let i = 0; i < VALID_COUNT; i++) {
      expect(decoded[String(i)]).toBeInstanceOf(CID)
    }
  })

  test('rangeRoot has exact Section 11 fields for valid-block range', () => {
    const indexMap = new Map<number, CID>()
    for (let i = 0; i < VALID_COUNT; i++) {
      indexMap.set(i, VALID_PROCESSED[i].blockCid)
    }
    const idx = buildBlockIndex(indexMap)
    const totalTxs = VALID_PROCESSED.reduce((sum, p) => sum + p.tacitTxCount, 0)
    const root = buildRangeRoot({
      genesisHeight: GENESIS,
      fromHeight: GENESIS,
      toHeight: GENESIS + BLOCK_COUNT - 1,
      tacitBlockCount: VALID_COUNT,
      tacitTxCount: totalTxs,
      blockIndexCid: idx.cid
    })
    const decoded = dagCbor.decode(root.bytes) as Record<string, unknown>
    expect(new Set(Object.keys(decoded))).toEqual(
      new Set(['v', 'genesis', 'from', 'to', 'blocks', 'tx', 'index'])
    )
    expect(decoded.v).toBe(1)
    expect(decoded.genesis).toBe(GENESIS)
    expect(decoded.from).toBe(GENESIS)
    expect(decoded.to).toBe(GENESIS + BLOCK_COUNT - 1)
    expect(decoded.blocks).toBe(VALID_COUNT)
  })

  test('JSON → CAR roundtrip: all genesis blocks survive encode/decode', async () => {
    const { CarReader } = await import('@ipld/car')
    for (let i = 0; i < VALID_COUNT; i++) {
      const processed = VALID_PROCESSED[i]
      const carBytes = buildBlockCarFile(processed)
      const reader = await CarReader.fromBytes(carBytes)
      const roots = await reader.getRoots()
      expect(roots).toHaveLength(1)
      expect(roots[0].toString()).toBe(processed.blockCid.toString())

      // Verify every CID in the processed block is present in the CAR
      for (const [key, { cid }] of processed.cids) {
        const entry = await reader.get(cid)
        expect(entry).toBeDefined()
      }
    }
  })

  test('multi-block CAR roundtrip: all valid blocks in one CAR', async () => {
    const { CarReader } = await import('@ipld/car')
    if (VALID_COUNT < 2) return
    const carBytes = buildCarFile(VALID_PROCESSED)
    const reader = await CarReader.fromBytes(carBytes)
    const roots = await reader.getRoots()
    expect(roots).toHaveLength(1)
    const rootBlock = await reader.get(roots[0])
    expect(rootBlock).toBeDefined()
    const root = dagCbor.decode(rootBlock!.bytes) as Record<string, unknown>
    expect(root.blocks).toBe(VALID_COUNT)
    expect(root.from).toBe(GENESIS)
  })
})

// ---------------------------------------------------------------------------
// Additional fixture blocks (outside genesis range) — per-opcode tests
// ---------------------------------------------------------------------------
const EXTRA_FIXTURES = [
  { height: 948314, file: 'fixture-948314.json', hasOpcodes: ['T_CETCH', 'T_CXFER', 'T_MINT'] },
  { height: 948362, file: 'fixture-948362.json', hasOpcodes: ['T_CETCH', 'T_BURN'] },
  { height: 948399, file: 'fixture-948399.json', hasOpcodes: ['T_AXFER'] },
  { height: 948488, file: 'fixture-948488.json', hasOpcodes: ['T_PETCH'] },
  { height: 948520, file: 'fixture-948520.json', hasOpcodes: ['T_PMINT'] },
]

describe('additional fixtures', () => {
  const scanner = new TacitEnvelopeScanner()
  for (const fix of EXTRA_FIXTURES) {
    test(`#${fix.height} matches declared opcodes and processes as a DAG`, () => {
      const fp = resolve(FIXTURE_DIR, fix.file)
      expect(existsSync(fp)).toBe(true)
      const block = JSON.parse(readFileSync(fp, 'utf8')) as BitcoinBlock
      const found = new Set<string>()
      for (const tx of block.tx) {
        for (const observation of scanner.scan(tx).observations) {
          if (!observation.opcodeName) continue
          found.add(observation.opcodeName)
          expect(observation.payload[0]).toBeDefined()
        }
      }
      expect(found).toEqual(new Set(fix.hasOpcodes))
      const processed = processBlock(block, 0, null)
      expect(processed).not.toBeNull()
      expect(processed!.tacitTxCount).toBeGreaterThan(0)
      expect(processed!.blockCid).toBeDefined()
    })
  }
})
