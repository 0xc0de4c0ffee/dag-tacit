import { describe, expect, test } from 'bun:test'
import { CarReader } from '@ipld/car'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { sha256 } from '@noble/hashes/sha2'
import {
  assembleCarFile, buildBlockCarFile, buildBlockIndex, buildCarFile, buildRangeRoot,
  createCarEntry, encodeVarint, indexCarEntries, indexCarOffsets, readVarint,
} from '../src/indexer/car.ts'
import { DagTacitGenerator, DagTacitWalker, encodeNode, processBlock } from '../src/indexer/index.ts'
import { decodeArchiveCar } from '../src/validator/index.ts'
import type { BitcoinBlock } from '../src/common/index.ts'

test('readVarint rejects values outside the safe-integer range', () => {
  expect(() => readVarint(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f), 0))
    .toThrow('varint overflow')
  expect(readVarint(encodeVarint(Number.MAX_SAFE_INTEGER), 0)).toEqual({ value: Number.MAX_SAFE_INTEGER, next: 8 })
})

test('CAR indexing rejects invalid headers and duplicate CID entries', async () => {
  const processed = processBlock(block(10, '01'), 0, null)!
  const car = buildBlockCarFile(processed)
  expect(() => indexCarEntries(Uint8Array.of(0x00))).toThrow()
  expect(() => indexCarEntries(car.subarray(0, 1))).toThrow()

  const reader = await CarReader.fromBytes(car)
  const [rootCid] = await reader.getRoots()
  const rootBlock = await reader.get(rootCid)
  const duplicate = new Uint8Array([...car, ...createCarEntry(rootCid, rootBlock!.bytes)])
  expect(indexCarEntries(duplicate).length).toBe(indexCarEntries(car).length + 1)
  expect(() => indexCarOffsets(duplicate)).toThrow('Duplicate CID in CAR')
  expect(() => DagTacitWalker.fromCar(duplicate)).toThrow('Duplicate CID in CAR')
})

test('byte-range indexing agrees with @ipld/car across block and range CARs', async () => {
  const a = processBlock(block(948242, '01'), 0, null)!
  const b = processBlock(block(948243, '02'), 1, a.blockCid)!
  for (const car of [buildBlockCarFile(a), buildCarFile([a, b])]) {
    const indexed = indexCarEntries(car)
    const expected: { cid: string; bytes: Uint8Array }[] = []
    const reader = await CarReader.fromBytes(car)
    for await (const entry of reader.blocks()) expected.push({ cid: entry.cid.toString(), bytes: entry.bytes })
    expect(indexed.map(entry => entry.cid)).toEqual(expected.map(entry => entry.cid))
    expect(indexed.map(entry => entry.length)).toEqual(expected.map(entry => entry.bytes.length))
    for (let i = 0; i < indexed.length; i++) {
      const entry = indexed[i]!
      expect(car.subarray(entry.offset, entry.offset + entry.length)).toEqual(expected[i]!.bytes)
    }
    const offsets = indexCarOffsets(car)
    expect(offsets.size).toBe(expected.length)
    for (const entry of indexed) {
      expect(offsets.get(entry.cid)).toEqual({ offset: entry.offset, length: entry.length })
    }
  }
})

test('getBlockByCid verifies the requested CID digest', async () => {
  const a = encodeNode({ label: 'a' })
  const b = encodeNode({ label: 'b' })
  const car = assembleCarFile(a.cid, [{ cid: a.cid, bytes: b.bytes }])
  const generator = new DagTacitGenerator()
  await expect(generator.getBlockByCid(car, a.cid.toString())).rejects.toThrow('CID digest mismatch')
})

function envelopeScript(opcodeHex = '21'): string {
  return `20${'11'.repeat(32)}ac00630554414349544c010101${opcodeHex}68`
}

function block(height: number, txidByte: string, opcode = '21'): BitcoinBlock {
  return {
    height,
    hash: txidByte.repeat(32),
    time: 1778117538 + height,
    nTx: 1,
    tx: [{
      txid: txidByte.repeat(32),
      fee: 0,
      version: 2,
      locktime: 0,
      vin: [{ txid: 'aa'.repeat(32), vout: 0, txinwitness: ['00', envelopeScript(opcode)], sequence: 0xffffffff }],
      vout: [{ value: 0, scriptPubKey: { hex: '' } }]
    }]
  }
}

describe('range root, block index, and CAR', () => {
  test('encodes full safe-integer varints and rejects invalid lengths', () => {
    expect(encodeVarint(0)).toEqual(Uint8Array.of(0))
    expect(encodeVarint(0x1_0000_0000)).toEqual(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x10))
    expect(encodeVarint(Number.MAX_SAFE_INTEGER)).toEqual(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f))
    expect(() => encodeVarint(-1)).toThrow()
    expect(() => encodeVarint(Number.MAX_SAFE_INTEGER + 1)).toThrow()
  })
  test('builds Section 12 block index with decimal string keys', () => {
    const a = processBlock(block(1, '01'), 0, null)
    const b = processBlock(block(2, '02'), 1, a!.blockCid)
    const idx = buildBlockIndex(new Map([[0, a!.blockCid], [1, b!.blockCid]]))
    const decoded = dagCbor.decode(idx.bytes) as Record<string, CID>
    expect(Object.keys(decoded)).toEqual(['0', '1'])
    expect(() => buildBlockIndex(new Map([[1, a!.blockCid]]))).toThrow(/contiguous/)
    expect(() => buildBlockIndex(new Map([[-1, a!.blockCid]]))).toThrow(/contiguous/)
    expect(() => buildBlockIndex(new Map([[0, a!.blockCid], [2, b!.blockCid]]))).toThrow(/contiguous/)
  })

  test('builds Section 11 range root with exact fields', () => {
    const a = processBlock(block(1, '01'), 0, null)
    const idx = buildBlockIndex(new Map([[0, a!.blockCid]]))
    const root = buildRangeRoot({ genesisHeight: 948242, fromHeight: 948242, toHeight: 948442, tacitBlockCount: 5, tacitTxCount: 12, blockIndexCid: idx.cid })
    const decoded = dagCbor.decode(root.bytes) as Record<string, unknown>
    expect(new Set(Object.keys(decoded))).toEqual(new Set(['v', 'genesis', 'from', 'to', 'blocks', 'tx', 'index']))
    expect(decoded.v).toBe(1)
    expect(decoded.genesis).toBe(948242)
    expect(decoded.from).toBe(948242)
    expect(decoded.to).toBe(948442)
    expect(decoded.blocks).toBe(5)
    expect(decoded.tx).toBe(12)
    expect(decoded.index).toBeInstanceOf(CID)
    for (const overrides of [
      { genesisHeight: 1 }, { fromHeight: 948241 }, { toHeight: 948241 },
      { tacitBlockCount: 0 }, { tacitBlockCount: 202 }, { tacitTxCount: 4 },
      { tacitTxCount: Number.NaN },
    ]) {
      expect(() => buildRangeRoot({
        genesisHeight: 948242, fromHeight: 948242, toHeight: 948442,
        tacitBlockCount: 5, tacitTxCount: 12, blockIndexCid: idx.cid, ...overrides,
      })).toThrow(/Invalid range/)
    }
  })

  test('builds non-empty CAR bytes from processed blocks', () => {
    const a = processBlock(block(948242, '01'), 0, null)
    const car = buildCarFile([a!])
    expect(car.length).toBeGreaterThan(0)
  })

  test('range CAR rejects reordered, repeated and pre-genesis source heights', () => {
    const a = processBlock(block(948242, '01'), 0, null)!
    const b = processBlock(block(948243, '02'), 1, a.blockCid)!
    expect(() => buildCarFile([b, a])).toThrow(/strictly increasing/)
    expect(() => buildCarFile([a, a])).toThrow(/strictly increasing/)
    const early = processBlock(block(948241, '03'), 0, null)!
    expect(() => buildCarFile([early])).toThrow(/strictly increasing/)
  })

  test('range CAR accepts non-mainnet genesis heights via options', async () => {
    const a = processBlock(block(100, '01'), 0, null)!
    const b = processBlock(block(101, '02'), 1, a.blockCid)!

    // default mainnet expectation still rejects sub-genesis heights
    expect(() => buildCarFile([a, b])).toThrow(/strictly increasing/)

    // signet/regtest callers pass genesisHeight: 0
    const car = buildCarFile([a, b], { genesisHeight: 0 })
    const reader = await CarReader.fromBytes(car)
    const [rootCid] = await reader.getRoots()
    const rootBytes = await reader.get(rootCid)
    const rootNode = dagCbor.decode(rootBytes!.bytes) as Record<string, unknown>
    expect(rootNode.v).toBe(1)
    expect(rootNode.genesis).toBe(0)
    expect(rootNode.from).toBe(100)
    expect(rootNode.to).toBe(101)
    expect(rootNode.blocks).toBe(2)
    expect(rootNode.tx).toBe(2)

    // buildRangeRoot honors expectedGenesisHeight and validates it
    const idx = buildBlockIndex(new Map([[0, a.blockCid]]))
    const ok = buildRangeRoot({
      genesisHeight: 0, expectedGenesisHeight: 0, fromHeight: 100, toHeight: 200,
      tacitBlockCount: 3, tacitTxCount: 9, blockIndexCid: idx.cid,
    })
    expect((dagCbor.decode(ok.bytes) as Record<string, unknown>).genesis).toBe(0)
    for (const bad of [-1, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 5]) {
      expect(() => buildRangeRoot({
        genesisHeight: 0, expectedGenesisHeight: bad, fromHeight: 100, toHeight: 200,
        tacitBlockCount: 3, tacitTxCount: 9, blockIndexCid: idx.cid,
      })).toThrow(/Invalid range/)
    }
  })

  test('single block CAR root is the Block node without a range wrapper', async () => {
    const prev = processBlock(block(9, '09'), 3, null)
    const a = processBlock(block(10, '01'), 4, prev!.blockCid)
    const car = buildBlockCarFile(a!)
    const reader = await CarReader.fromBytes(car)
    const roots = await reader.getRoots()
    expect(roots).toHaveLength(1)

    const rootBlock = await reader.get(roots[0])
    expect(rootBlock).toBeDefined()
    const decoded = dagCbor.decode(rootBlock!.bytes) as Record<string, unknown>
    const blockEntry = a!.cids.get('block')!
    expect('node' in blockEntry).toBe(true)
    if ('node' in blockEntry) expect(Object.keys(blockEntry.node as object)).toEqual(['height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v'])
    expect(new Set(Object.keys(decoded))).toEqual(new Set(['height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v']))
    expect(decoded.block).toBe(4)
    expect((decoded.parent as CID).toString()).toBe(prev!.blockCid.toString())
    expect(await reader.get(decoded.parent as CID)).toBeUndefined()
    expect(decoded.height).toBe(10)
    expect(decoded.hash).toBeInstanceOf(Uint8Array)
    expect(decoded.txs).toBeDefined()
    expect(decoded.index).toBeUndefined()
    for await (const entry of reader.blocks()) {
      expect(entry.cid.multihash.code).toBe(0x12)
      expect(entry.cid.multihash.digest).toEqual(sha256(entry.bytes))
    }
    const archive = await decodeArchiveCar(car)
    expect(archive.cid.equals(a!.blockCid)).toBe(true)
    expect(archive.node.parent?.equals(prev!.blockCid)).toBe(true)
  })

  test('CAR root, block index, and rebased block nodes satisfy Sections 11 and 12', async () => {
    const a = processBlock(block(948242, '01'), 0, null)
    const b = processBlock(block(948243, '02'), 1, a!.blockCid)
    const car = buildCarFile([a!, b!])
    const reader = await CarReader.fromBytes(car)
    const roots = await reader.getRoots()
    expect(roots).toHaveLength(1)

    const rootBlock = await reader.get(roots[0])
    expect(rootBlock).toBeDefined()
    const root = dagCbor.decode(rootBlock!.bytes) as Record<string, unknown>
    expect(root.genesis).toBe(948242)
    expect(root.from).toBe(948242)
    expect(root.to).toBe(948243)
    expect(root.blocks).toBe(2)
    expect(root.tx).toBe(2)

    const indexBlock = await reader.get(root.index as CID)
    expect(indexBlock).toBeDefined()
    const index = dagCbor.decode(indexBlock!.bytes) as Record<string, CID>
    expect(Object.keys(index)).toEqual(['0', '1'])

    const firstBlockEntry = await reader.get(index['0'])
    expect(firstBlockEntry).toBeDefined()
    const firstBlock = dagCbor.decode(firstBlockEntry!.bytes) as Record<string, unknown>
    const secondBlockEntry = await reader.get(index['1'])
    expect(secondBlockEntry).toBeDefined()
    const secondBlock = dagCbor.decode(secondBlockEntry!.bytes) as Record<string, unknown>
    expect(firstBlock.block).toBe(0)
    expect(firstBlock.parent).toBeNull()
    expect(secondBlock.block).toBe(1)
    expect((secondBlock.parent as CID).toString()).toBe(index['0'].toString())

    const entries = new Map<string, Uint8Array>()
    for await (const entry of reader.blocks()) {
      expect(entry.cid.multihash.digest).toEqual(sha256(entry.bytes))
      entries.set(entry.cid.toString(), entry.bytes)
    }
    const visited = new Set<string>()
    function traverse(id: CID): void {
      const key = id.toString()
      if (visited.has(key)) return
      const bytes = entries.get(key)
      expect(bytes).toBeDefined()
      visited.add(key)
      if (id.code === 0x55) return // raw binary leaf, no child links
      function visit(value: unknown): void {
        const linked = CID.asCID(value)
        if (linked) traverse(linked)
        else if (Array.isArray(value)) value.forEach(visit)
        else if (value && typeof value === 'object' && !(value instanceof Uint8Array))
          Object.values(value).forEach(visit)
      }
      visit(dagCbor.decode(bytes!))
    }
    traverse(roots[0])
    expect(visited.size).toBe(entries.size)
  })
})
