import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '@noble/hashes/sha2'
import { concatBytes } from '@noble/hashes/utils'
import { CID } from 'multiformats/cid'
import { encodeNode } from '../src/indexer/index.ts'
import { assembleCarFile, createCarEntry } from '../src/indexer/car.ts'
import {
  DagTacitGenerator,
  DagTacitWalker,
  LARGE_WITNESS_LINK_BYTES,
  TacitValidator,
  buildBlockCarFile,
  buildCarFile,
  buildMerkleBranch,
  bytesToHex,
  computeMerkleRootFromBranch,
  hexToBytes,
  indexCarOffsets,
  processBlock,
  serializeBitcoinTx,
  type BitcoinBlock,
  type BitcoinTx,
} from '../src/index.ts'
import { parseBitcoinHeader, powLimitForNetwork } from '../src/validator/bitcoin.ts'

function hash256Display(raw: Uint8Array): string {
  const h = sha256(sha256(raw))
  const rev = new Uint8Array(h.length)
  for (let i = 0; i < h.length; i++) rev[i] = h[h.length - 1 - i]!
  return bytesToHex(rev)
}

function makeSyntheticTx(witness: Uint8Array[], prevTxidByte = 0x11, sequence = 0xfffffffd): {
  tx: BitcoinTx
  rawHex: string
} {
  const prevTxid = new Uint8Array(32).fill(prevTxidByte)
  const sig = new Uint8Array(0)
  const outScript = hexToBytes(`5120${'44'.repeat(32)}`)
  const vout = [{ value: 10_000, pubkey: outScript }]
  const rawStripped = serializeBitcoinTx({
    version: 2,
    locktime: 0,
    vin: [{ txid: prevTxid, vout: 0, sig, sequence, witness: [] }],
    vout,
  })
  const rawFull = serializeBitcoinTx({
    version: 2,
    locktime: 0,
    vin: [{ txid: prevTxid, vout: 0, sig, sequence, witness }],
    vout,
  })
  const txid = hash256Display(rawStripped)
  const wtxid = hash256Display(rawFull)
  const rawHex = bytesToHex(rawFull)
  return {
    rawHex,
    tx: {
      txid,
      tx_index: 1,
      hash: wtxid,
      version: 2,
      size: rawFull.length,
      weight: rawStripped.length * 3 + rawFull.length,
      locktime: 0,
      fee: 0.00001,
      hex: rawHex,
      vin: [{
        txid: bytesToHex(prevTxid),
        vout: 0,
        sequence,
        scriptSig: { hex: '' },
        txinwitness: witness.map(bytesToHex),
        prevout: { value: 0.00011, scriptPubKey: { hex: bytesToHex(outScript) }, height: 948200, generated: false },
      }],
      vout: [{ n: 0, value: 0.0001, scriptPubKey: { hex: bytesToHex(outScript) } }],
    },
  }
}

function serializeBitcoinHeader(fields: {
  version: number
  previousblockhash: string
  merkleroot: string
  time: number
  bits: string
  nonce: number
}): Uint8Array {
  const bytes = new Uint8Array(80)
  const view = new DataView(bytes.buffer)
  view.setInt32(0, fields.version, true)
  bytes.set(hexToBytes(fields.previousblockhash).reverse(), 4)
  bytes.set(hexToBytes(fields.merkleroot).reverse(), 36)
  view.setUint32(68, fields.time, true)
  bytes.set(hexToBytes(fields.bits).reverse(), 72)
  view.setUint32(76, fields.nonce, true)
  return bytes
}

function strictSyntheticBlock(height: number, txidFill: number, oversized = false, time = 1_778_117_538, bits = '17021ff0', nonce = 42): {
  block: BitcoinBlock
  rawHex: string
  witnessScript: Uint8Array
  headerBytes: Uint8Array
} {
  const payload = oversized
    ? new Uint8Array(LARGE_WITNESS_LINK_BYTES + 128).fill(0x21)
    : hexToBytes('0121' + 'ab'.repeat(32))
  // OP_FALSE OP_IF <push "TACIT"> ... OP_ENDIF (oversized triggers raw 0x55 CIDv1 leaf)
  const script = new Uint8Array([
    0x00, 0x63, 0x05, 0x54, 0x41, 0x43, 0x49, 0x54, 0x01, 0x01,
    ...(oversized ? [0x4d, payload.length & 0xff, (payload.length >> 8) & 0xff] : [0x4c, payload.length]),
    ...payload,
    0x68,
  ])
  const coinbaseTxid = 'aa'.repeat(32)
  const { tx, rawHex } = makeSyntheticTx([Uint8Array.of(0x01), script, new Uint8Array(33).fill(0xc0)], txidFill)
  const allTxids = [coinbaseTxid, tx.txid]
  const branch = buildMerkleBranch(allTxids, 1)
  const merkleRoot = computeMerkleRootFromBranch(tx.txid, 1, branch.branch)
  const headerBytes = serializeBitcoinHeader({
    version: 0x20000000,
    previousblockhash: '00'.repeat(32),
    merkleroot: merkleRoot,
    time,
    bits,
    nonce,
  })
  return {
    rawHex,
    witnessScript: script,
    headerBytes,
    block: {
      height,
      hash: hash256Display(headerBytes),
      previousblockhash: '00'.repeat(32),
      merkleroot: merkleRoot,
      version: 0x20000000,
      bits,
      nonce,
      time,
      nTx: 2,
      tx: [
        { txid: coinbaseTxid, vin: [{ coinbase: '01' }], vout: [] },
        tx,
      ],
    },
  }
}

describe('DagTacitWalker & TacitValidator.verifyBlockCar', () => {
  test('lazily walks genesis CAR, verifies CIDs, resolves paths, and reconstructs raw tx bytes', () => {
    const genesis = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/block-948242.json'), 'utf8')) as BitcoinBlock
    const processed = processBlock(genesis, 0, null)
    expect(processed).not.toBeNull()
    const car = buildBlockCarFile(processed!)

    const walker = DagTacitWalker.fromCar(car)
    expect(walker.roots).toEqual([processed!.blockCid.toString()])
    expect(walker.verifyCid(walker.roots[0]!)).toBe(true)

    const block = walker.getBlock()
    expect(block.v).toBe(1)
    expect(block.height).toBe(948242)
    expect(block.txs.length).toBe(processed!.tacitTxCount)

    const tx0 = walker.getTxAt(undefined, 0)
    expect(bytesToHex(tx0.txid)).toBe(bytesToHex((walker.getTx(block.txs[0]!)).txid))
    expect(walker.resolvePath('/height')).toBe(948242)
    expect(walker.resolvePath('/txs/0/vin/0/witness/1')).toBeInstanceOf(Uint8Array)

    const reconstructed = walker.reconstructRawTx(tx0)
    expect(bytesToHex(reconstructed)).toBe(genesis.tx.find(t => t.txid === bytesToHex(tx0.txid))!.hex)
  })

  test('resolves > 64 KB raw (0x55) witness leaves in rehydrateTx, resolvePath, and reconstructRawTx', () => {
    const { block, rawHex, witnessScript } = strictSyntheticBlock(948300, 0x33, true)
    expect(witnessScript.length).toBeGreaterThan(LARGE_WITNESS_LINK_BYTES)

    const generator = new DagTacitGenerator()
    const built = generator.fromBlock(block, null, 0, block.tx.map(t => t.txid))
    expect(built).not.toBeNull()

    const walker = DagTacitWalker.fromCar(built!.carBytes)
    const tx0 = walker.getTxAt(undefined, 0)
    expect(CID.asCID(tx0.vin[0]!.witness[1])).not.toBeNull()

    const leaf = walker.resolveWitnessItem(tx0.vin[0]!.witness[1]!)
    expect(leaf).toEqual(witnessScript)
    const link = CID.asCID(tx0.vin[0]!.witness[1])!
    const damaged = DagTacitWalker.fromMap(new Map([[link.toString(), new Uint8Array(1)]]))
    expect(() => damaged.resolveWitnessItem(link)).toThrow('CID digest mismatch')
    expect(() => damaged.getRawBlock(link)).toThrow('CID digest mismatch')
    expect(walker.resolvePath('/txs/0/vin/0/witness/1')).toEqual(witnessScript)
    expect(walker.resolvePath('/header/nTx')).toBe(2)

    const rehydrated = walker.rehydrateTx(tx0)
    expect(rehydrated.vin[0]!.witness[1]).toEqual(witnessScript)
    expect(CID.asCID(tx0.vin[0]!.witness[1])).not.toBeNull() // does not mutate cached Tx
    expect(bytesToHex(walker.reconstructRawTx(tx0))).toBe(rawHex)

    const validator = new TacitValidator()
    const check = validator.verifyBlockCar(built!.carBytes)
    expect(check.ok).toBe(true)
    expect(check.verifiedTxs).toBe(1)
    expect(check.errors).toEqual([])
  })

  test('walks Block.parent chains via fromMap and RangeRoot CARs via walkRange', () => {
    const generator = new DagTacitGenerator()
    const s1 = strictSyntheticBlock(948242, 0x12, false, 1_778_117_538)
    const b1 = generator.fromBlock(s1.block, null, 0, s1.block.tx.map(t => t.txid))!
    const s2 = strictSyntheticBlock(948243, 0x24, true, 1_778_118_138)
    const b2 = generator.fromBlock(s2.block, b1.rootCid, 1, s2.block.tx.map(t => t.txid))!

    // Combine blocks from both CARs into one BlockStore map
    const map = new Map<string, Uint8Array>()
    for (const bytes of [b1.carBytes, b2.carBytes]) {
      for (const [cid, slice] of indexCarOffsets(bytes)) {
        map.set(cid, bytes.subarray(slice.offset, slice.offset + slice.length))
      }
    }
    const chainWalker = DagTacitWalker.fromMap(map, [b2.rootCid.toString()])
    const chain = chainWalker.walkChain()
    expect(chain.map(b => b.height)).toEqual([948243, 948242])

    // Also test walkRange on a buildCarFile() RangeRoot CAR
    const rangeCar = buildCarFile([b1.processed, b2.processed])
    const rangeWalker = DagTacitWalker.fromCar(rangeCar)
    const rangeBlocks = rangeWalker.walkRange()
    expect(rangeBlocks.map(b => b.height)).toEqual([948242, 948243])
  })

  test('TacitValidator.verifyBlockCar passes valid strict CARs and detects tampered bytes', () => {
    const { block } = strictSyntheticBlock(948250, 0x55, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    const validator = new TacitValidator()

    const okResult = validator.verifyBlockCar(built.carBytes)
    expect(okResult.ok).toBe(true)
    expect(okResult.height).toBe(948250)
    expect(okResult.txCount).toBe(1)
    expect(okResult.verifiedTxs).toBe(1)
    expect(okResult.errors).toEqual([])
    const tx = block.tx[1]!
    const trustedWtxids = new Map([[tx.txid, tx.hash!]])
    expect(validator.verifyBlockCar(built.carBytes, { trustedWtxids }).ok).toBe(true)
    trustedWtxids.set(tx.txid, '00'.repeat(32))
    expect(validator.verifyBlockCar(built.carBytes, { trustedWtxids }).ok).toBe(false)
    trustedWtxids.clear()
    expect(validator.verifyBlockCar(built.carBytes, { trustedWtxids }).ok).toBe(false)

    // Corrupt a payload byte inside the Tx block in CAR without changing its CID
    const tampered = Uint8Array.from(built.carBytes)
    const txCid = DagTacitWalker.fromCar(built.carBytes).getBlock().txs[0]!.toString()
    const txSlice = indexCarOffsets(tampered).get(txCid)!
    tampered[txSlice.offset + Math.floor(txSlice.length / 2)] ^= 0xff

    expect(() => DagTacitWalker.fromCar(tampered).getTxAt(undefined, 0)).toThrow('CID digest mismatch')
    // Corrupted CBOR or CID digest mismatch fails closed cleanly
    try {
      const badResult = validator.verifyBlockCar(tampered)
      expect(badResult.ok).toBe(false)
      expect(badResult.errors.length).toBeGreaterThan(0)
    } catch (err) {
      expect(err).toBeInstanceOf(Error)
    }
  })

  test('walkRange enforces contiguous canonical BlockIndex keys', () => {
    const { block } = strictSyntheticBlock(948260, 0x77, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    const walker = DagTacitWalker.fromCar(built.carBytes)
    const blockCid = built.rootCid
    const blockBytes = walker.getRawBlock(blockCid)!

    const makeRangeWalker = (index: Record<string, CID>): DagTacitWalker => {
      const indexNode = encodeNode(index)
      const rangeNode = encodeNode({ v: 1, genesis: 948242, from: 948260, to: 948260, blocks: 1, tx: 1, index: indexNode.cid })
      return DagTacitWalker.fromMap(new Map([
        [rangeNode.cid.toString(), rangeNode.bytes],
        [indexNode.cid.toString(), indexNode.bytes],
        [blockCid.toString(), blockBytes],
      ]), [rangeNode.cid.toString()])
    }
    expect(makeRangeWalker({ '0': blockCid }).walkRange()).toHaveLength(1)
    expect(() => makeRangeWalker({ '00': blockCid }).walkRange()).toThrow(/canonical decimal/)
    expect(() => makeRangeWalker({ '1': blockCid }).walkRange()).toThrow(/contiguous/)
  })

  test('chain verification requires a proof even when the header is present', async () => {
    const { block } = strictSyntheticBlock(948260, 0x77, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    const walker = DagTacitWalker.fromCar(built.carBytes)
    const { merkleProof, ...partial } = walker.getTxAt(undefined, 0)
    expect(merkleProof).toBeDefined()
    const tx = encodeNode(partial)
    const root = encodeNode({ ...walker.getBlock(), txs: [tx.cid] })
    const result = await new TacitValidator().verifyCarChain([assembleCarFile(root.cid, [root, tx])])
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain('missing Merkle proof')
  })

  test('verifyBlockCar rejects Block.hash that does not match the serialized header', () => {
    const { block } = strictSyntheticBlock(948260, 0x77, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    const validator = new TacitValidator()

    // Real header hash passes default verification
    expect(validator.verifyBlockCar(built.carBytes).ok).toBe(true)

    // Forged Block.hash that no longer equals the serialized header digest
    const forged = { ...block, hash: 'ff'.repeat(32) }
    const forgedBuilt = new DagTacitGenerator().fromBlock(forged, null, 0, forged.tx.map(t => t.txid))!

    const strict = validator.verifyBlockCar(forgedBuilt.carBytes)
    expect(strict.ok).toBe(false)
    expect(strict.errors.some(e => e.includes('does not match Block.hash'))).toBe(true)

    const skipped = validator.verifyBlockCar(forgedBuilt.carBytes, { verifyHeaderHash: false })
    expect(skipped.ok).toBe(true)
    expect(skipped.errors).toEqual([])
  })

  test('verifyBlockCar rejects unreachable extra CAR blocks', () => {
    const { block } = strictSyntheticBlock(948270, 0x99, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    const validator = new TacitValidator()
    expect(validator.verifyBlockCar(built.carBytes).ok).toBe(true)

    // Append a well-formed but unreferenced DAG-CBOR block to the CAR
    const extra = encodeNode({ stray: 'unreachable' })
    const tampered = concatBytes(built.carBytes, createCarEntry(extra.cid, extra.bytes))
    const res = validator.verifyBlockCar(tampered)
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('unreachable'))).toBe(true)
  })

  test('verifyBlockCar enforces the compact nBits PoW target per network', () => {
    const validator = new TacitValidator()

    // Synthetic mainnet bits '17021ff0' give a ~2^181 target; a fixed nonce cannot meet it
    const { block } = strictSyntheticBlock(948270, 0x88, false)
    const built = new DagTacitGenerator().fromBlock(block, null, 0, block.tx.map(t => t.txid))!
    expect(validator.verifyBlockCar(built.carBytes).ok).toBe(true) // PoW off by default
    const pow = validator.verifyBlockCar(built.carBytes, { verifyPow: true })
    expect(pow.ok).toBe(false)
    expect(pow.errors.some(e => e.includes('does not meet compact bits PoW target'))).toBe(true)

    // Regtest bits '207fffff' give a ~2^255 target; grind nonce until the header meets it
    const regtestLimit = powLimitForNetwork('regtest')
    let regtest: ReturnType<typeof strictSyntheticBlock> | null = null
    for (let nonce = 0; nonce < 10_000; nonce++) {
      const candidate = strictSyntheticBlock(948271, 0x99, false, 1_778_117_538, '207fffff', nonce)
      if (parseBitcoinHeader(candidate.headerBytes, regtestLimit).meetsPowTarget) {
        regtest = candidate
        break
      }
    }
    expect(regtest).not.toBeNull()
    const regtestBuilt = new DagTacitGenerator().fromBlock(regtest!.block, null, 0, regtest!.block.tx.map(t => t.txid))!
    // Default options (hash check only) must not choke on regtest bits exceeding the mainnet limit
    expect(validator.verifyBlockCar(regtestBuilt.carBytes).ok).toBe(true)
    const regtestPow = validator.verifyBlockCar(regtestBuilt.carBytes, { verifyPow: true, network: 'regtest' })
    expect(regtestPow.ok).toBe(true)
    expect(regtestPow.errors).toEqual([])

    // The same regtest header fails under the mainnet PoW limit
    const wrongNetwork = validator.verifyBlockCar(regtestBuilt.carBytes, { verifyPow: true })
    expect(wrongNetwork.ok).toBe(false)
  })
})
