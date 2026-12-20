import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import * as dagCbor from '@ipld/dag-cbor'
import { concatBytes } from '@noble/hashes/utils'
import { encodeNode } from '../src/indexer/index.ts'
import { createCarEntry } from '../src/indexer/car.ts'
import {
  DagTacitGenerator,
  TacitValidator,
  buildMerkleBranch,
  computeMerkleRootFromBranch,
  verifyMerkleBranch,
  decodeTacitOperation,
  bytesToHex,
  hashDisplayHex,
  serializeBlockHeader,
  type BitcoinBlock,
  type Tx,
} from '../src/index.ts'

// ── Shared Test Helpers ──────────────────────────────────────────────────────

function push(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) return new Uint8Array([0x00])
  if (bytes.length <= 0x4b) return new Uint8Array([bytes.length, ...bytes])
  if (bytes.length <= 0xff) return new Uint8Array([0x4c, bytes.length, ...bytes])
  return new Uint8Array([0x4d, bytes.length & 0xff, bytes.length >> 8, ...bytes])
}

function envelopeHex(payload: Uint8Array, opts: { canonicalPrefix?: boolean; extraBodyOps?: number[] } = {}): string {
  const { canonicalPrefix = true, extraBodyOps = [] } = opts
  const prefix = canonicalPrefix ? new Uint8Array([0x20, ...new Uint8Array(32).fill(0x02), 0xac]) : new Uint8Array(0)
  const script = new Uint8Array([
    ...prefix,
    0x00, 0x63, // OP_FALSE OP_IF
    ...push(new Uint8Array([0x54, 0x41, 0x43, 0x49, 0x54])), // TACIT
    ...push(new Uint8Array([0x01])), // version 1
    ...extraBodyOps,
    ...push(payload),
    0x68, // OP_ENDIF
  ])
  return Buffer.from(script).toString('hex')
}

function taprootWitness(leafHex: string): string[] {
  return ['00'.repeat(64), leafHex, 'c0' + '02'.repeat(32)]
}

function makeStrictBlock(
  height: number,
  txids: string[],
  selectedIndex: number,
  payload: Uint8Array,
  parentHash = '00'.repeat(32),
): BitcoinBlock {
  const merkleroot = computeMerkleRootFromBranch(txids[0], 0, buildMerkleBranch(txids, 0).branch)
  const headerFields = {
    version: 0x20000000,
    previousblockhash: parentHash,
    merkleroot,
    time: 1733000000 + height,
    bits: '17021ff0',
    nonce: height,
  }
  const tx = txids.map((txid, index) => index === selectedIndex
    ? {
        txid,
        tx_index: index,
        version: 2,
        locktime: 0,
        fee: 0.00002,
        vin: [
          {
            txid: '09'.repeat(32),
            vout: 0,
            sequence: 0xffffffff,
            txinwitness: taprootWitness(envelopeHex(payload)),
            prevout: { value: 0.002, scriptPubKey: { hex: '5120' + '77'.repeat(32) } },
          },
        ],
        vout: [{ value: 0.00198, n: 0, scriptPubKey: { hex: '5120' + '88'.repeat(32) } }],
      }
    : {
        txid,
        tx_index: index,
        version: 2,
        locktime: 0,
        vin: [{
          txid: '09'.repeat(32),
          vout: index + 1,
          sequence: 0xffffffff,
          txinwitness: [],
          prevout: { value: 0.001, scriptPubKey: { hex: '5120' + '77'.repeat(32) } },
        }],
        vout: [{ value: 0.00099, n: 0, scriptPubKey: { hex: '5120' + '88'.repeat(32) } }],
      })
  return {
    height,
    hash: hashDisplayHex(serializeBlockHeader(headerFields)),
    previousblockhash: headerFields.previousblockhash,
    merkleroot,
    version: headerFields.version,
    bits: headerFields.bits,
    nonce: headerFields.nonce,
    time: headerFields.time,
    nTx: txids.length,
    tx,
  }
}

// ── 1. Standalone Architecture & Zero-DB Boundary ────────────────────────────

describe('Standalone dag-tacit boundary & CIDv1 API', () => {
  const generator = new DagTacitGenerator()
  const validator = new TacitValidator()

  function importedFiles(root: string, forbidden: readonly string[]): Set<string> {
    const visited = new Set<string>()
    function walk(filePath: string) {
      if (visited.has(filePath)) return
      visited.add(filePath)
      const content = readFileSync(filePath, 'utf8')
      for (const bad of forbidden) expect(content.includes(bad)).toBe(false)
      const re = /from\s+['"]([^'"]+)['"]/g
      let m: RegExpExecArray | null
      while ((m = re.exec(content)) !== null) {
        if (m[1].startsWith('.')) walk(resolve(dirname(filePath), m[1]))
      }
    }
    walk(resolve(import.meta.dir, root))
    return visited
  }

  test('src/common/ dependency graph is shared-only: zero indexer/ or validator/ imports', () => {
    const forbidden = [
      '../indexer/', './indexer/', 'src/indexer/', '/indexer/',
      '../validator/', './validator/', 'src/validator/', '/validator/',
    ]
    const visited = importedFiles('../src/common/index.ts', forbidden)
    expect(visited.size).toBeGreaterThanOrEqual(4)
  })

  test('src/indexer/ dependency graph is standalone: zero validator/, DB, RPC, IPFS, fs, or scripts imports', () => {
    const forbidden = [
      '../validator/', './validator/', 'src/validator/', '/validator/',
      'src/db/', '/db/', 'lib/infra', 'drizzle-orm', '@libsql/client', 'bun:sqlite',
      'scripts/', "'fs'", "'node:fs'", '"fs"', '"node:fs"',
    ]
    const visited = importedFiles('../src/indexer/index.ts', forbidden)
    expect(visited.size).toBeGreaterThan(6)
  })

  test('fromBlock() + inspectCar() + getBlockByCid() enables stateless CIDv1 edge wallet flow', async () => {
    const txids = ['10'.repeat(32), '20'.repeat(32), '30'.repeat(32), '40'.repeat(32)]
    const block = makeStrictBlock(961000, txids, 2, new Uint8Array([0x24, ...new Uint8Array(64).fill(0xab)]))
    const built = generator.fromBlock(block, null, 0, txids)!
    const inspected = await validator.inspectCar(built.carBytes)
    const manifest = JSON.parse(JSON.stringify(inspected.manifest))

    expect(inspected.evidence.hasHeaderTuple).toBe(true)
    expect(inspected.evidence.verifiedMerkleProofs).toBe(1)
    expect(inspected.evidence.vinsWithPrevout).toBe(1)

    const txEntry = manifest.txs[0]
    expect(await generator.getBlockByCid(built.carBytes, manifest.blockCid)).not.toBeNull()
    const txBytes = await generator.getBlockByCid(built.carBytes, txEntry.txCid)
    expect(txBytes).not.toBeNull()

    const decodedTx = dagCbor.decode<Tx>(txBytes!)
    expect('carriers' in decodedTx).toBe(false)
    expect(verifyMerkleBranch(bytesToHex(decodedTx.txid), decodedTx.index, decodedTx.merkleProof!, manifest.merkleRoot)).toBe(true)

    // Unknown CIDv1 lookup misses return null rather than throwing
    expect(await generator.getBlockByCid(built.carBytes, 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')).toBeNull()
  })

  test('summarizes partial verbosity-2 genesis fixture without fabricating missing evidence', async () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/block-948242.json'), 'utf8')) as BitcoinBlock
    const built = generator.buildBlockCar(raw, 0, null)!
    const inspected = await validator.inspectCar(built.carBytes)
    expect(inspected.evidence.height).toBe(948242)
    expect(inspected.evidence.hasHeaderTuple).toBe(false)
    const chain = await validator.verifyCarChain([built.carBytes])
    expect(chain.ok).toBe(false)
    expect(chain.errors.join(' ')).toContain('missing Bitcoin header')
    expect(inspected.evidence.txsWithRawBytes).toBe(2)
    expect(inspected.evidence.vinsWithPrevout).toBe(0)
    expect(inspected.records.length).toBeGreaterThan(0)
  })
})

// ── 2. Consecutive CAR Chain Verification ────────────────────────────────────

describe('Consecutive Block CAR chain verification', () => {
  const generator = new DagTacitGenerator()
  const validator = new TacitValidator()
  const payload = new Uint8Array([0x24, ...new Uint8Array(64).fill(0x22)])

  test('verifies a valid 3-block CAR chain and detects broken parent CID or height', async () => {
    const txids0 = ['01'.repeat(32), '02'.repeat(32)]
    const txids1 = ['03'.repeat(32), '04'.repeat(32), '05'.repeat(32)]
    const txids2 = ['06'.repeat(32)]

    const block0 = makeStrictBlock(960000, txids0, 1, payload)
    const block1 = makeStrictBlock(960001, txids1, 2, payload, block0.hash)
    const block2 = makeStrictBlock(960005, txids2, 0, payload, block1.hash)
    const b0 = generator.fromBlock(block0, null, 0, txids0)!
    const b1 = generator.fromBlock(block1, b0.rootCid, 1, txids1)!
    const b2 = generator.fromBlock(block2, b1.rootCid, 2, txids2)!

    const ok = await validator.verifyCarChain([b0.carBytes, b1.carBytes, b2.carBytes])
    expect(ok.ok).toBe(true)
    expect(ok.blockCount).toBe(3)
    expect(ok.firstHeight).toBe(960000)
    expect(ok.lastHeight).toBe(960005)
    expect(ok.tipCid).toBe(b2.rootCid.toString())

    // Verify typed OpcodeView via TacitValidator.inspectPayload()
    const view = new TacitValidator().inspectPayload(payload)
    expect(view?.descriptor.hex).toBe('0x24')
    expect(view?.descriptor.family).toBe('issuance')
    expect(view?.acceptance.state).toBe('pending')

    // Skipping b1 breaks parent CID and tacitBlockIndex
    const broken = await validator.verifyCarChain([b0.carBytes, b2.carBytes])
    expect(broken.ok).toBe(false)
    expect(broken.errors.length).toBeGreaterThanOrEqual(2)

    // Wrong parent CID at consecutive height/index still fails parent link verification
    const wrongParentB1 = generator.fromBlock(makeStrictBlock(960001, txids1, 2, payload), null, 1, txids1)!
    const mismatch = await validator.verifyCarChain([b0.carBytes, wrongParentB1.carBytes])
    expect(mismatch.ok).toBe(false)
    expect(mismatch.errors.some(e => e.toLowerCase().includes('parent'))).toBe(true)
  })

  test('offset CAR segment passes by default and fails with requireRooted', async () => {
    const txids0 = ['01'.repeat(32)]
    const txids1 = ['03'.repeat(32)]
    const block0 = makeStrictBlock(970000, txids0, 0, payload)
    const block1 = makeStrictBlock(970001, txids1, 0, payload, block0.hash)
    const b0 = generator.fromBlock(block0, null, 0, txids0)!
    const b1 = generator.fromBlock(block1, b0.rootCid, 1, txids1)!

    // An offset segment (non-zero tacit index, non-null parent) is valid by default
    const segment = await validator.verifyCarChain([b1.carBytes])
    expect(segment.ok).toBe(true)
    expect(segment.blockCount).toBe(1)

    // { requireRooted: true } demands block === 0 and parent === null
    const rooted = await validator.verifyCarChain([b1.carBytes], { requireRooted: true })
    expect(rooted.ok).toBe(false)
    expect(rooted.errors.some(e => e.includes('rooted chain must start at tacit index 0'))).toBe(true)
    expect(rooted.errors.some(e => e.includes('rooted chain must have null parent'))).toBe(true)

    // A chain that genuinely starts at index 0 with null parent passes requireRooted
    const rootedOk = await validator.verifyCarChain([b0.carBytes], { requireRooted: true })
    expect(rootedOk.ok).toBe(true)
  })

})

// ── 3. Bitcoin Merkle Inclusion Proofs ───────────────────────────────────────

describe('Bitcoin Merkle inclusion proofs', () => {
  test('single-tx, even-count, and odd-count blocks verify and reject tampering', () => {
    const txids = ['11', '22', '33', '44', '55'].map(b => b.repeat(32))
    expect(verifyMerkleBranch(txids[0], 0, buildMerkleBranch([txids[0]], 0).branch, txids[0])).toBe(true)

    for (const count of [2, 3, 4, 5]) {
      const slice = txids.slice(0, count)
      const root = computeMerkleRootFromBranch(slice[0], 0, buildMerkleBranch(slice, 0).branch)
      for (let i = 0; i < slice.length; i++) {
        const proof = buildMerkleBranch(slice, i)
        expect(verifyMerkleBranch(slice[i], i, proof.branch, root)).toBe(true)
        if (i < count - 1 || count % 2 === 0) {
          expect(verifyMerkleBranch(slice[i], i ^ 1, proof.branch, root)).toBe(false)
        }
        const bad = proof.branch.map(b => new Uint8Array(b))
        bad[0][0] ^= 0xff
        expect(verifyMerkleBranch(slice[i], i, bad, root)).toBe(false)
      }
    }
    expect(() => buildMerkleBranch([txids[0]], 1)).toThrow()
    expect(verifyMerkleBranch('deadbeef', 0, [], txids[0])).toBe(false)
    // CVE-2012-2459 duplicate-tail loophole: in a 3-tx block, tx[2] duplicated at index 3 must be rejected when nTx=3
    const three = txids.slice(0, 3)
    const root3 = computeMerkleRootFromBranch(three[0], 0, buildMerkleBranch(three, 0).branch)
    const branch2 = buildMerkleBranch(three, 2).branch
    expect(verifyMerkleBranch(three[2], 2, branch2, root3, 3)).toBe(true)
    expect(verifyMerkleBranch(three[2], 3, branch2, root3, 3)).toBe(false)
    // Wrong branch depth must also be rejected when nTx is supplied
    expect(verifyMerkleBranch(three[2], 2, branch2.slice(0, 1), root3, 3)).toBe(false)
  })
})

// ── 4. Adversarial Corpus & Wire-Decoder Fuzzing ─────────────────────────────

describe('Adversarial corpus & wire-decoder fuzzing', () => {
  const generator = new DagTacitGenerator()
  const validator = new TacitValidator()

  test('mixed block: ordinary, mainnet 948829 malformed, future 0xFD, reserved 0x49, noncanonical OP_0, spam vin[0] + canonical vin[1]', async () => {
    const txids = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(b => b.repeat(32))
    const merkleRoot = computeMerkleRootFromBranch(txids[0], 0, buildMerkleBranch(txids, 0).branch)
    const mainnet948829Malformed = '0063065441434954014c0428aabbcc68'
    const truncatedSpam = '00630554414349540101'

    const p3 = { value: 0.0001, scriptPubKey: { hex: '5120' + '11'.repeat(32) } }
    const block: BitcoinBlock = {
      height: 960000, hash: 'ff'.repeat(32), previousblockhash: 'ee'.repeat(32),
      merkleroot: merkleRoot, version: 0x20000000, bits: '17034219', nonce: 42,
      time: 1733100000, nTx: txids.length,
      tx: [
        { txid: txids[0], tx_index: 0, version: 2, locktime: 0, vin: [{ txid: '00'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: ['00', '51'] }], vout: [{ value: 1, n: 0, scriptPubKey: { hex: '5120' + '01'.repeat(32) } }] },
        { txid: txids[1], tx_index: 1, version: 2, locktime: 0, vin: [{ txid: '01'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: ['00', mainnet948829Malformed] }], vout: [{ value: 0.0001, n: 0, scriptPubKey: { hex: '5120' + '02'.repeat(32) } }] },
        { txid: txids[2], tx_index: 2, version: 2, locktime: 0, fee: 0.00001, vin: [{ txid: '02'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: taprootWitness(envelopeHex(new Uint8Array([0xfd, 1, 2, 3]))) }], vout: [{ value: 0.0001, n: 0, scriptPubKey: { hex: '5120' + '03'.repeat(32) } }] },
        { txid: txids[3], tx_index: 3, version: 2, locktime: 0, vin: [{ txid: '03'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: taprootWitness(envelopeHex(new Uint8Array([0x49, 0xaa, 0xbb]))) }], vout: [{ value: 0.0001, n: 0, scriptPubKey: { hex: '5120' + '04'.repeat(32) } }] },
        { txid: txids[4], tx_index: 4, version: 2, locktime: 0, vin: [{ txid: '04'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: taprootWitness(envelopeHex(new Uint8Array([0x24, ...new Uint8Array(32).fill(0x11)]), { extraBodyOps: [0x00] })) }], vout: [{ value: 0.0001, n: 0, scriptPubKey: { hex: '5120' + '05'.repeat(32) } }] },
        { txid: txids[5], tx_index: 5, version: 2, locktime: 0, vin: [{ txid: '05'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: ['00', truncatedSpam] }, { txid: '06'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: taprootWitness(envelopeHex(new Uint8Array([0x6d, ...new Uint8Array(40).fill(0x33)]))) }], vout: [{ value: 0.0001, n: 0, scriptPubKey: { hex: '5120' + '06'.repeat(32) } }] },
        { txid: txids[6], tx_index: 6, version: 2, locktime: 0, vin: [{ txid: '07'.repeat(32), vout: 0, sequence: 0xffffffff, prevout: p3, txinwitness: ['00', '51'] }], vout: [{ value: 0.5, n: 0, scriptPubKey: { hex: '5120' + '07'.repeat(32) } }] },
      ],
    }

    const built = generator.fromBlock(block, null, 0, txids)!
    expect(validator.scanBlock(block).diagnostics.some(d => d.txid === txids[1] && d.vin === 0)).toBe(true)
    expect(validator.scanBlock(block).diagnostics.some(d => d.txid === txids[5] && d.vin === 0)).toBe(true)

    const inspected = await validator.inspectCar(built.carBytes)
    // Index-all policy: tx1 (malformed-only) is archived too; only ordinary txs 0 & 6 are skipped.
    expect(inspected.evidence.txCount).toBe(5)
    expect(inspected.evidence.verifiedMerkleProofs).toBe(5)
    expect(inspected.manifest.txs.map(t => t.txIndex)).toEqual([1, 2, 3, 4, 5])
    for (const t of inspected.manifest.txs) {
      expect(await generator.getBlockByCid(built.carBytes, t.txCid)).not.toBeNull()
    }
    expect(inspected.records.map(r => [r.txIndex, r.vin, r.opcodeByte, r.status])).toEqual([
      [1, 0, null, 'malformed'],
      [2, 0, 0xfd, 'unknown-opcode'],
      [3, 0, 0x49, 'reserved'],
      [4, 0, 0x24, 'noncanonical'],
      [5, 0, null, 'malformed'],
      [5, 1, 0x6d, 'canonical'],
    ])
  })

  test('wire-decoder truncation and fuzz inputs never throw across all 25 dispatched opcodes', () => {
    const dispatched = [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2b, 0x2c, 0x36, 0x37, 0x39, 0x3c, 0x3d, 0x5b, 0x5c, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6c, 0x6d, 0x6e]
    for (const op of dispatched) {
      for (const len of [1, 2, 5, 16, 33, 65, 160, 256, 512]) {
        const buf = new Uint8Array(len)
        buf[0] = op
        for (let i = 1; i < len; i++) buf[i] = (i * 31 + op) & 0xff
        expect(() => decodeTacitOperation(buf)).not.toThrow()
      }
    }
    expect(decodeTacitOperation(new Uint8Array(0))).toBeNull()
  })
})

describe('TacitProtocol facade', () => {
  test('scanTx, decode, projectBlock, describeOpcode & deriveAssetId', async () => {
    const { TacitProtocol } = await import('../src/validator/index.ts')
    const { decodeArchiveCar } = await import('../src/validator/index.ts')
    const protocol = new TacitProtocol()
    expect(protocol.scanner).toBeDefined()

    // Valid T_MINT wire payload: 0x24 + assetId(32) + supply(32) + pubkey(33) + cap(8) + metaLen(2) + issuerSig(64)
    const payload = new Uint8Array(1 + 32 + 32 + 33 + 8 + 2 + 64)
    payload[0] = 0x24
    const txids = ['aa'.repeat(32), 'bb'.repeat(32)]
    const block = makeStrictBlock(948242, txids, 1, payload)

    // scanTx: EnvelopeScan on a plain BitcoinTx
    const scan = protocol.scanTx(block.tx[1])
    expect(scan.observations.length).toBeGreaterThan(0)
    expect(scan.observations[0].vin).toBe(0)

    // scanBlock: BlockScanReport in Bitcoin order
    const report = protocol.scanBlock(block)
    expect(report.height).toBe(948242)
    expect(report.selectedTxs.length).toBe(1)
    expect(report.selectedTxs[0].txid).toBe(txids[1])
    expect(report.selectedTxs[0].observations.length).toBe(1)

    // wire-layout members
    const wireOutputs = protocol.assetOutputWire(payload)
    expect(wireOutputs).not.toBeNull()
    expect(wireOutputs!.map(o => o.vout)).toEqual([0])
    expect(protocol.outputCandidates(payload)).toEqual([{ vout: 0, role: 'asset-note' }])
    expect(protocol.tacitOutputCount(0x24, payload)).toBe(1)
    const assoc = protocol.candidateAssetAssociation(payload)
    expect(typeof assoc.reason).toBe('string')

    // decode: structural wire decode only
    const op = protocol.decode(payload)
    expect(op).not.toBeNull()
    expect(op!.kind).toBe('mint')
    expect(protocol.decode(new Uint8Array(0))).toBeNull()

    // projectBlock: TacitDagRecord[] from an archived block CAR
    const generator = new DagTacitGenerator()
    const built = generator.fromBlock(block, null, 0, txids)!
    const archive = await decodeArchiveCar(built.carBytes)
    const records = protocol.projectBlock(archive)
    expect(records.length).toBe(1)
    expect(records[0].height).toBe(948242)
    expect(records[0].opcodeByte).toBe(0x24)

    // readonly members
    expect(protocol.describeOpcode(0x24).byte).toBe(0x24)
    const assetId = protocol.deriveAssetId('ab'.repeat(32), 0)
    expect(assetId.length).toBe(32)
    // deterministic + different vout => different id
    expect(protocol.deriveAssetId('ab'.repeat(32), 1)).not.toEqual(assetId)
  })
})
