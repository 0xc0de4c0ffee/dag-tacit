import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { CarReader } from '@ipld/car'
import {
  TacitValidator,
  buildBlockCarFile,
  bytesToHex,
  processBlock,
  type BitcoinBlock,
  type Block,
} from '../../src/index.ts'
import { createOfflineHeliaClient } from '../src/client.ts'
import { HELIA_CLIENT_ROOT } from '../src/config.ts'
import { indexBlockWithHelia, indexBlocksWithHelia, loadBlockFromFile } from '../src/indexer.ts'

const FIXTURE_DIR = resolve(HELIA_CLIENT_ROOT, '../tests/fixtures')
const GENESIS_HEIGHT = 948242
const GENESIS_BLOCK_COUNT = 25
const GENESIS_BLOCK_CID = 'bafyreiefctxbq22l4kl4qg27dfdoaoelc2uxuxccmuhfputl7hkmzcnn6q'

let tempRoot = ''

beforeAll(() => {
  mkdirSync(resolve(HELIA_CLIENT_ROOT, '.helia-store'), { recursive: true })
  tempRoot = mkdtempSync(resolve(HELIA_CLIENT_ROOT, '.helia-store/test-'))
})

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
})

function loadGenesisFixtures(): BitcoinBlock[] {
  return Array.from({ length: GENESIS_BLOCK_COUNT }, (_, i) =>
    loadBlockFromFile(resolve(FIXTURE_DIR, `block-${GENESIS_HEIGHT + i}.json`)))
}

async function carBlockMap(carBytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const reader = await CarReader.fromBytes(carBytes)
  const blocks = new Map<string, Uint8Array>()
  for await (const block of reader.blocks()) {
    blocks.set(block.cid.toString(), block.bytes)
  }
  return blocks
}

describe('offline Helia dag-tacit client', () => {
  test('starts offline with no network brokers or routers', async () => {
    const client = await createOfflineHeliaClient({
      network: 'mainnet',
      storeDir: resolve(tempRoot, 'offline'),
      networkEnabled: false,
    })
    try {
      expect(client.config.networkEnabled).toBe(false)
      expect(client.helia.status).toBe('stopped')
      expect(client.helia.hasBlockBroker('trustless-gateway')).toBe(false)
      expect(client.helia.hasBlockBroker('bitswap')).toBe(false)
      expect(await client.blockstoreStats()).toEqual({ blocks: 0, bytes: 0 })
    } finally {
      await client.close()
    }
  })

  test('indexes all 25 cached verbosity-2 genesis fixtures with byte-for-byte CID parity', async () => {
    const client = await createOfflineHeliaClient({
      network: 'mainnet',
      storeDir: resolve(tempRoot, 'parity'),
      networkEnabled: false,
    })
    try {
      const results = await indexBlocksWithHelia(client, loadGenesisFixtures())
      // Of the 25 cached mainnet genesis heights, 948242/948247/948262 contain
      // Tacit envelope starts (4 selected transactions total).
      expect(results).toHaveLength(3)
      expect(results.map(result => result.height)).toEqual([948242, 948247, 948262])
      expect(results.reduce((sum, result) => sum + result.tacitTxCount, 0)).toBe(4)
      expect(results[0]!.blockCid.toString()).toBe(GENESIS_BLOCK_CID)
      for (const result of results) {
        expect(result.parity?.ok).toBe(true)
        expect(result.parity?.expectedBlockCid).toBe(result.blockCid.toString())
        expect(result.parity?.checkedEntries).toBe(result.cids.size)
        const stored = await client.getDagCbor<Block>(result.blockCid)
        expect(stored.height).toBe(result.height)
        expect(stored.txs).toHaveLength(result.txCids.length)
      }
      const stats = await client.blockstoreStats()
      expect(stats.blocks).toBeGreaterThanOrEqual(7)
      expect(stats.bytes).toBeGreaterThan(0)
    } finally {
      await client.close()
    }
  })

  test('exports and imports a real strict mainnet CAR that passes TacitValidator.verifyBlockCar', async () => {
    const source = await createOfflineHeliaClient({
      network: 'mainnet',
      storeDir: resolve(tempRoot, 'car-source'),
      networkEnabled: false,
    })
    const target = await createOfflineHeliaClient({
      network: 'mainnet',
      storeDir: resolve(tempRoot, 'car-target'),
      networkEnabled: false,
    })
    try {
      const block = loadBlockFromFile(resolve(FIXTURE_DIR, 'strict-block-948876.json'))
      expect(block.height).toBe(948876)
      const canonical = processBlock(block, 0, null)
      expect(canonical).not.toBeNull()
      const canonicalBlocks = await carBlockMap(buildBlockCarFile(canonical!))

      const indexed = await indexBlockWithHelia(source, block, 0, null)
      expect(indexed).not.toBeNull()
      expect(indexed!.parity?.ok).toBe(true)
      expect(indexed!.blockCid.toString()).toBe(canonical!.blockCid.toString())

      const carBytes = await source.exportCar(indexed!.blockCid)
      const reader = await CarReader.fromBytes(carBytes)
      expect((await reader.getRoots()).map(cid => cid.toString())).toEqual([indexed!.blockCid.toString()])
      expect(await carBlockMap(carBytes)).toEqual(canonicalBlocks)

      const verification = new TacitValidator().verifyBlockCar(carBytes, { verifyHeaderHash: true, verifyPow: true, network: 'mainnet' })
      expect(verification.ok).toBe(true)
      expect(verification.errors).toEqual([])
      expect(verification.verifiedTxs).toBe(indexed!.tacitTxCount)
      expect(verification.verifiedTxs).toBe(1)

      const importedRoots = await target.importCar(carBytes)
      expect(importedRoots.map(cid => cid.toString())).toEqual([indexed!.blockCid.toString()])
      const imported = await target.getDagCbor<Block>(indexed!.blockCid)
      expect(imported.height).toBe(948876)
      expect(imported.txs).toHaveLength(indexed!.txCids.length)
      expect(await target.getBlockBytes(indexed!.blockCid)).toEqual(await source.getBlockBytes(indexed!.blockCid))
    } finally {
      await source.close()
      await target.close()
    }
  })
})
