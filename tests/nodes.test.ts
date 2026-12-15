import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import {
  buildTxNode, buildVinEntry, buildVoutEntry, encodeNode, hexToBytes, nodeWithValue, processBlock,
  type BlockSourceOptions,
} from '../src/indexer/index.ts'
import { validateStrictSourceBlock, validateStrictSourceTx } from '../src/validator/bitcoin.ts'
import { buildBlockCarFile } from '../src/indexer/car.ts'
import { decodeArchiveCar } from '../src/validator/index.ts'
import { carrierRecords } from '../src/validator/envelope.ts'
import { selectPoolCarrierRecords } from '../src/validator/index.ts'
import type { BitcoinBlock, ProcessedBlock, Tx } from '../src/common/index.ts'


/** Strict-source checks run before the non-validating indexer builds nodes. */
function strictProcessBlock(block: BitcoinBlock, tacitBlockIndex: number, prevBlockCid: CID | null,
  options: BlockSourceOptions = {}): ProcessedBlock | null {
  validateStrictSourceBlock(block)
  const processed = processBlock(block, tacitBlockIndex, prevBlockCid, options)
  if (processed && !(nodeWithValue(processed.cids.get('block'), 'block node').node as { header?: unknown }).header)
    throw new Error('Missing complete Bitcoin header tuple in strict source')
  return processed
}

function envelopeScript(opcodeHex = '21'): string {
  const pubkey = '11'.repeat(32)
  return `20${pubkey}ac00630554414349544c010101${opcodeHex}68`
}

function fixtureBlock(): BitcoinBlock {
  return {
    height: 948242,
    hash: '00'.repeat(32),
    previousblockhash: '11'.repeat(32),
    time: 1778117538,
    nTx: 1,
    tx: [{
      txid: '22'.repeat(32),
      tx_index: 9,
      fee: 0.00000011,
      version: 2,
      locktime: 0,
      vin: [{
        txid: '33'.repeat(32),
        vout: 1,
        txinwitness: ['aa', envelopeScript('21')],
        scriptSig: { hex: '51' },
        prevout: { value: 0.00000123, scriptPubKey: { hex: '5120' + '44'.repeat(32) } },
        sequence: 4294967295
      }],
      vout: [{ value: 0.00000001, scriptPubKey: { hex: '5120' + '55'.repeat(32) } }]
    }]
  }
}

describe('DAG node builders', () => {
  test('buildTxNode accepts prebuilt VinEntry/VoutEntry arrays without RPC inputs or outputs', () => {
    const vin = [buildVinEntry(fixtureBlock().tx[0].vin[0])]
    const vout = [buildVoutEntry(fixtureBlock().tx[0].vout[0])]
    const node = buildTxNode({ txid: '22'.repeat(32) }, 0, vin, vout)
    expect(node.vin).toBe(vin)
    expect(node.vout).toBe(vout)
    expect(node.fee).toBeNull()
  })

  test('builds VinEntry with clean IPLD fields and nullable prevout', () => {
    const vin = fixtureBlock().tx[0].vin[0]
    const witnessItems = vin.txinwitness!.map(w => hexToBytes(w))
    const node = buildVinEntry(vin, witnessItems)
    expect(Object.keys(node)).toEqual(['txid', 'vout', 'sequence', 'witness', 'sig', 'prevout'])
    expect(node.prevout?.value).toBe(123)
    expect(node.witness).toEqual(witnessItems)
    expect(node.witness.every(item => item instanceof Uint8Array)).toBe(true)
    expect(node.txid).toBeInstanceOf(Uint8Array)
  })

  test('builds VoutEntry with exact fields', () => {
    const vout = fixtureBlock().tx[0].vout[0]
    const node = buildVoutEntry(vout)
    expect(Object.keys(node)).toEqual(['pubkey', 'value'])
    expect(node.pubkey).toBeInstanceOf(Uint8Array)
    expect(node.value).toBe(1)
  })

  test('processes block into linked IPLD DAG nodes', () => {
    const result = processBlock(fixtureBlock(), 0, null)
    expect(result).not.toBeNull()
    expect(result!.tacitTxCount).toBe(1)
    const blockEntry = result!.cids.get('block')!
    expect('node' in blockEntry).toBe(true)
    if ('node' in blockEntry) expect(Object.keys(blockEntry.node as object)).toEqual(['height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v'])
    const block = dagCbor.decode(result!.cids.get('block')!.bytes) as Record<string, unknown>
    expect(new Set(Object.keys(block))).toEqual(new Set(['height', 'hash', 'parent', 'block', 'tx', 'time', 'txs', 'v']))
    expect(block.v).toBe(1)
    expect(block.block).toBe(0)
    expect(block.parent).toBeNull()
    expect(block.height).toBe(948242)
    expect(block.hash).toBeInstanceOf(Uint8Array)
    expect(block.tx).toBe(1)
    expect(block.time).toBe(1778117538)
    expect(Array.isArray(block.txs)).toBe(true)
    expect((block.txs as CID[])[0]).toBeInstanceOf(CID)
    const txNode = nodeWithValue(result!.cids.get(`tx-${fixtureBlock().tx[0].txid}`), 'tx node').node as Tx
    expect(txNode.fee).toBe(11)
    expect('valid' in txNode).toBe(false)
    expect('carriers' in txNode).toBe(false)
  })

  test('archives a later-input native pool spend without claiming validity', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = ['aa']
    block.tx[0].vin.push({
      txid: '44'.repeat(32),
      vout: 2,
      txinwitness: ['bb', envelopeScript('6d')],
      sequence: 0xffffffff,
    })
    const result = processBlock(block, 0, null)
    expect(result?.blockCid).toBeInstanceOf(CID)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    expect(txNode.vin[1].witness[1]).toEqual(hexToBytes(envelopeScript('6d')))
    expect('carriers' in txNode).toBe(false)
  })

  test('archives a framed non-pool later-input carrier without implying Tacit output credit', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = ['aa']
    block.tx[0].vin.push({
      txid: '44'.repeat(32), vout: 2, sequence: 0xffffffff,
      txinwitness: ['bb', envelopeScript('21'), 'cc'],
    })
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    expect(txNode.vin[1].witness[1]).toEqual(hexToBytes(envelopeScript('21')))
  })

  test('discovers uppercase-hex magic on a later input and retains its witness bytes', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = ['aa']
    block.tx[0].vin.push({
      txid: '44'.repeat(32), vout: 2, sequence: 0xffffffff,
      txinwitness: ['bb', envelopeScript('6d').toUpperCase(), 'cc'],
    })
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    for (let i = 0; i < 3; i++) {
      expect(txNode.vin[1].witness[i]).toEqual(hexToBytes(block.tx[0].vin[1].txinwitness![i]))
    }
  })

  test('retains later pool spend when input zero also has an envelope', () => {
    const block = fixtureBlock()
    block.tx[0].vin.push({
      txid: '44'.repeat(32), vout: 2, sequence: 0xffffffff,
      txinwitness: ['bb', envelopeScript('6d')],
    })
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    expect(txNode.vin[0].witness.length).toBeGreaterThanOrEqual(2)
    expect(txNode.vin[1].witness[1]).toEqual(hexToBytes(envelopeScript('6d')))
    expect('carriers' in txNode).toBe(false)
  })

  test('retains every witness for multiple later spend inputs', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = ['aa']
    for (let i = 1; i <= 2; i++) {
      block.tx[0].vin.push({
        txid: `${i + 3}${i + 3}`.repeat(32), vout: i, sequence: 0xffffffff,
        txinwitness: ['bb', envelopeScript('6d'), 'cc'],
      })
    }
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    for (let i = 1; i <= 2; i++) {
      expect(txNode.vin[i].witness).toHaveLength(3)
      expect(txNode.vin[i].witness[1]).toEqual(hexToBytes(envelopeScript('6d')))
    }
  })

  test('archives a vin[2] pool spend with empty vin[0] and preserves its witness link', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = []
    block.tx[0].vin.push(
      { txid: '44'.repeat(32), vout: 0, sequence: 0xffffffff, txinwitness: ['bb'] },
      { txid: '55'.repeat(32), vout: 1, sequence: 0xffffffff, txinwitness: ['cc', envelopeScript('6d')] },
    )
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
    const txNode = nodeWithValue(result!.cids.get(`tx-${block.tx[0].txid}`), 'tx node').node as Tx
    expect(txNode.vin[2].witness[1]).toEqual(hexToBytes(envelopeScript('6d')))
  })

  test('classifies later pool carriers by position without asserting protocol acceptance', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness = ['aa']
    block.tx[0].vin.push(
      { txid: '44'.repeat(32), vout: 0, sequence: 0xffffffff, txinwitness: ['bb', envelopeScript('6d')] },
      { txid: '55'.repeat(32), vout: 1, sequence: 0xffffffff, txinwitness: ['cc', envelopeScript('6d')] },
    )
    expect(selectPoolCarrierRecords(carrierRecords(block.tx[0])).map(r => [r.vin, r.disposition]))
      .toEqual([[1, 'candidate-spend'], [2, 'candidate-spend']])

    block.tx[0].vin[0].txinwitness = ['aa', envelopeScript('21')]
    expect(selectPoolCarrierRecords(carrierRecords(block.tx[0])).map(r => [r.vin, r.disposition]))
      .toEqual([[0, 'not-pool'], [1, 'candidate-spend'], [2, 'candidate-spend']])

    block.tx[0].vin[0].txinwitness = ['aa', envelopeScript('6c')]
    expect(selectPoolCarrierRecords(carrierRecords(block.tx[0])).map(r => [r.vin, r.disposition]))
      .toEqual([[0, 'candidate-shield'], [1, 'suppressed-by-shield'], [2, 'suppressed-by-shield']])
    block.tx[0].vin[0].txinwitness = ['aa']
    block.tx[0].vin[1].txinwitness = ['bb', envelopeScript('6c')]
    expect(selectPoolCarrierRecords(carrierRecords(block.tx[0])).map(r => [r.vin, r.disposition]))
      .toEqual([[1, 'invalid-position'], [2, 'candidate-spend']])
  })

  test('archives reserved and unknown witness bytes without a positive validity flag', () => {
    for (const byte of ['49', 'ff']) {
      const block = fixtureBlock()
      block.tx[0].vin[0].txinwitness![1] = envelopeScript(byte)
      const result = processBlock(block, 0, null)
      expect(result?.tacitTxCount).toBe(1)
    }
  })

  test('noncanonical but discoverable envelope is archived without a positive flag', () => {
    const block = fixtureBlock()
    block.tx[0].vin[0].txinwitness![1] = '00630554414349540101012168'
    const result = processBlock(block, 0, null)
    expect(result?.tacitTxCount).toBe(1)
  })
})

describe('strict source & Bitcoin header evidence', () => {
  const source = (): BitcoinBlock => ({
    height: 948242, hash: 'ab'.repeat(32), previousblockhash: '11'.repeat(32),
    merkleroot: '22'.repeat(32), bits: '1703a30c', nonce: 1, version: 0x20000000,
    time: 1778117538, nTx: 3,
    tx: [{
      tx_index: 2, txid: 'cd'.repeat(32), version: 2, locktime: 0, fee: 0,
      vin: [{ txid: 'ef'.repeat(32), vout: 0, sequence: 0xffffffff,
        prevout: { value: 0.0001, scriptPubKey: { hex: '5120' + '77'.repeat(32) } },
        txinwitness: ['00', `20${'11'.repeat(32)}ac00630554414349544c0101012168`] }],
      vout: [{ n: 0, value: 0, scriptPubKey: { hex: '' } }],
    }],
  })

  test('strict source requires complete Bitcoin header + verbosity-3 prevouts and preserves explicit zero fee', () => {
    const strict = strictProcessBlock(source(), 0, null)
    const txNode = nodeWithValue(strict?.cids.get(`tx-${'cd'.repeat(32)}`), 'tx node').node as Tx
    expect(txNode).toMatchObject({ fee: 0 })
    expect(txNode.vin[0].prevout).not.toBeNull()

    const noPrevout = source()
    delete noPrevout.tx[0].vin[0].prevout
    expect(() => strictProcessBlock(noPrevout, 0, null)).toThrow('Missing verbosity-3 vin[0].prevout in strict source')

    const noHeader = source()
    delete noHeader.merkleroot
    expect(() => strictProcessBlock(noHeader, 0, null)).toThrow('header')
  })

  test('allBlockTxids must list every transaction in the block', () => {
    expect(() => processBlock(source(), 0, null, { allBlockTxids: ['aa'.repeat(32)] }))
      .toThrow('allBlockTxids must list every Bitcoin tx in the block')
  })

  test('height-0 header evidence normalizes an omitted parent to zero', () => {
    const genesis = source()
    genesis.height = 0
    delete genesis.previousblockhash
    const processed = strictProcessBlock(genesis, 0, null)
    const blockNode = nodeWithValue(processed?.cids.get('block'), 'block node').node as { header?: { previous: Uint8Array } }
    expect(blockNode.header?.previous).toEqual(new Uint8Array(32))
  })

  test('strict source rejects missing tx_index, mutated required fields, coinbase witness, and non-increasing positions', () => {
    const missingIdx = source()
    delete missingIdx.tx[0].tx_index
    expect(processBlock(missingIdx, 0, null)).not.toBeNull()
    expect(() => strictProcessBlock(missingIdx, 0, null)).toThrow('tx_index')

    for (const mutate of [
      (b: BitcoinBlock) => { delete b.tx[0].version },
      (b: BitcoinBlock) => { delete b.tx[0].locktime },
      (b: BitcoinBlock) => { delete b.tx[0].vin[0].sequence },
      (b: BitcoinBlock) => { delete b.tx[0].vin[0].txinwitness },
      (b: BitcoinBlock) => { delete b.tx[0].vout[0].n },
      (b: BitcoinBlock) => { b.tx[0].vout[0].n = 1 },
      (b: BitcoinBlock) => { b.tx[0].vout[0].value = Number.NaN },
      (b: BitcoinBlock) => { b.tx[0].vout[0].value = -1 },
      (b: BitcoinBlock) => { b.tx[0].fee = Infinity },
      (b: BitcoinBlock) => { b.tx[0].fee = -0.1 },
    ]) {
      const b = source()
      mutate(b)
      expect(() => validateStrictSourceTx(b.tx[0], b.nTx)).toThrow()
    }

    const coinbase = source()
    coinbase.tx[0].vin[0].coinbase = '01'
    delete coinbase.tx[0].vin[0].txid
    expect(() => validateStrictSourceTx(coinbase.tx[0], coinbase.nTx)).toThrow(/Coinbase/)

    const legacy = source()
    legacy.tx[0].vin.push({ txid: 'ee'.repeat(32), vout: 1, sequence: 1, scriptSig: { hex: '51' }, prevout: { value: 0.0001, scriptPubKey: { hex: '76a914' + '00'.repeat(20) + '88ac' } } })
    validateStrictSourceTx(legacy.tx[0], legacy.nTx!)

    const outOfRange = source()
    outOfRange.tx[0].tx_index = 3
    expect(() => strictProcessBlock(outOfRange, 0, null)).toThrow('exceeds block nTx')
    const duplicate = source()
    duplicate.tx.push(structuredClone(duplicate.tx[0]))
    expect(() => strictProcessBlock(duplicate, 0, null)).toThrow('Non-increasing')
  })

  test('new block CAR retains complete RPC header, raw tx, nullable fee, and prevout evidence', async () => {
    const blk: BitcoinBlock = {
      height: 948242, hash: '11'.repeat(32), previousblockhash: '22'.repeat(32),
      merkleroot: '33'.repeat(32), bits: '1703a30c', nonce: 0, version: -1,
      time: 1778117538, nTx: 1,
      tx: [{
        txid: '44'.repeat(32), tx_index: 0, version: 2, locktime: 0,
        vin: [{ txid: '55'.repeat(32), vout: 0, sequence: 0xffffffff, scriptSig: { hex: '' },
          txinwitness: ['00', `20${'66'.repeat(32)}ac00630554414349540101012168`] }],
        vout: [{ n: 0, value: 0, scriptPubKey: { hex: '6a' } }],
      }],
    }
    const script = Buffer.from(blk.tx[0].vin[0].txinwitness![1], 'hex')
    const body = Buffer.concat([
      Buffer.from('01' + '55'.repeat(32) + '0000000000ffffffff', 'hex'),
      Buffer.from('010000000000000000016a', 'hex'),
    ])
    const stripped = Buffer.concat([Buffer.from('02000000', 'hex'), body, Buffer.alloc(4)])
    const raw = Buffer.concat([Buffer.from('020000000001', 'hex'), body,
      Buffer.from([2, 1, 0, script.length]), script, Buffer.alloc(4)])
    const hash = (bytes: Uint8Array) => {
      const first = createHash('sha256').update(bytes).digest()
      return createHash('sha256').update(first).digest().reverse().toString('hex')
    }
    blk.tx[0].hex = raw.toString('hex')
    blk.tx[0].txid = hash(stripped)
    blk.tx[0].hash = hash(raw)
    blk.tx[0].size = raw.length
    blk.tx[0].weight = stripped.length * 3 + raw.length

    blk.tx[0].vin[0].prevout = { value: 0, scriptPubKey: { hex: '5120' + '88'.repeat(32) }, height: 948240, generated: false }
    const withPrevout = await decodeArchiveCar(buildBlockCarFile(strictProcessBlock(blk, 0, null)!))
    expect(withPrevout.header?.nTx).toBe(1)
    expect(withPrevout.node.header?.nTx).toBe(1)
    expect(withPrevout.txs[0].node.fee).toBeNull()
    expect(withPrevout.txs[0].rawBytes).toEqual(Uint8Array.from(raw))
    expect(withPrevout.txs[0].vin[0].node.prevout).toEqual({
      value: 0, script: Uint8Array.from(Buffer.from('5120' + '88'.repeat(32), 'hex')),
      height: 948240, generated: false,
    })

    delete blk.tx[0].vin[0].prevout
    expect(() => strictProcessBlock(blk, 0, null)).toThrow('Missing verbosity-3')
    const permissiveWithoutPrevout = await decodeArchiveCar(buildBlockCarFile(processBlock(blk, 0, null)!))
    expect(permissiveWithoutPrevout.txs[0].vin[0].node.prevout).toBeNull()
  })

  test('automatically links >64KB witness items as raw (0x55) CIDv1 blocks and roundtrips CAR', async () => {
    const bigPayloadHex = 'ab'.repeat(70_000) // 70 KB > 64 KB threshold
    const blk = fixtureBlock()
    blk.tx[0].vin[0].txinwitness = ['00', envelopeScript('21'), bigPayloadHex]
    const processed = processBlock(blk, 0, null)!
    const txNode = nodeWithValue(processed.cids.get(`tx-${blk.tx[0].txid}`), 'tx node').node as Tx
    // Small items stay inline Uint8Array; >64KB item becomes a raw (0x55) CIDv1 link
    expect(txNode.vin[0].witness[0]).toBeInstanceOf(Uint8Array)
    expect(txNode.vin[0].witness[1]).toBeInstanceOf(Uint8Array)
    const bigCid = CID.asCID(txNode.vin[0].witness[2])
    expect(bigCid).not.toBeNull()
    expect(bigCid!.code).toBe(0x55)
    expect(processed.cids.has(`witness-${blk.tx[0].txid}-0-2`)).toBe(true)

    const car = buildBlockCarFile(processed)
    const decoded = await decodeArchiveCar(car)
    expect(decoded.txs[0].vin[0].witness[2].length).toBe(70_000)
    expect(decoded.txs[0].vin[0].witness[2][0]).toBe(0xab)
    expect(decoded.txs[0].vin[0].witness[2][69_999]).toBe(0xab)
  })
})
