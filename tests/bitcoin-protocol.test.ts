import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { sha256 } from '@noble/hashes/sha2'
import { secp256k1 } from '@noble/curves/secp256k1'
import type { BitcoinRpcClient, BitcoinTx } from '../src/common/index.ts'
import { compactBitsTarget, headerLinksToPrevious, parseBitcoinHeader } from '../src/validator/bitcoin.ts'
import { parseRawBitcoinBlock } from '../src/validator/bitcoin.ts'
import { bitcoinInclusionTrace, type BitcoinInclusionRpc } from '../src/validator/bitcoin.ts'
import { checkTacitCommitReveal } from '../src/validator/bitcoin.ts'
import {
  buildMerkleBranch,
  computeMerkleRootFromBranch,
  expectedMerkleDepth,
  verifyMerkleBranch,
} from '../src/validator/bitcoin.ts'
import { findReorgCutoff } from '../scripts/lib/infra.ts'
import { fetchVerboseBlock, fetchVerboseBlockWithPrevouts } from '../scripts/lib/infra.ts'

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(value.match(/../g)!.map(byte => Number.parseInt(byte, 16)))
}

describe('isolated Bitcoin header checks', () => {
  const GENESIS = fromHex(
    '01000000' +
    '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    '29ab5f49ffff001d1dac2b7c',
  )

  test('genesis digest, merkle root, bits, PoW, and previous link', () => {
    const parsed = parseBitcoinHeader(GENESIS)
    expect(parsed.hash).toBe('000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f')
    expect(parsed.merkleRoot).toBe('4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b')
    expect(parsed.bits).toBe(0x1d00ffff)
    expect(parsed.meetsPowTarget).toBe(true)
    expect(headerLinksToPrevious(GENESIS, '00'.repeat(32))).toBe(true)
    expect(headerLinksToPrevious(GENESIS, '11'.repeat(32))).toBe(false)
  })

  test('changed nonce fails PoW without claiming chain verification', () => {
    const altered = Uint8Array.from(GENESIS)
    altered[76] ^= 1
    expect(parseBitcoinHeader(altered).meetsPowTarget).toBe(false)
  })

  test('RPC-observed height 948242 header matches local archived block identity (not a trusted checkpoint)', () => {
    const observed = fromHex('00a00220e1eef25ea11564f9dbbb7995c001b119de762b5cf3af000000000000000000005c46710e69d21606150eec411422b0b395d3fc48f8d0054163e85c48f904267aa2ebfb69f01f021755ad624a')
    const header = parseBitcoinHeader(observed)
    expect(header.hash).toBe('00000000000000000001faaa331b2bcbb9896e97d0c40ad2b78855a1f769b832')
    expect(header.previousHash).toBe('00000000000000000000aff35c2b76de19b101c09579bbdbf96415a15ef2eee1')
    expect(header.merkleRoot).toBe('7a2604f9485ce8634105d0f848fcd395b3b0221441ec0e150616d2690e71465c')
    expect(header.meetsPowTarget).toBe(true)
  })

  test('rejects malformed compact targets and header lengths', () => {
    for (const bits of [0, 0x1d80ffff, 0x23010000, 0x1d010000, 0x1dffffff, 0x1e00ffff]) {
      expect(() => compactBitsTarget(bits)).toThrow()
    }
    expect(() => parseBitcoinHeader(new Uint8Array(79))).toThrow()
    expect(() => headerLinksToPrevious(GENESIS, 'abc')).toThrow()
  })
})

describe('raw Bitcoin block parser', () => {
  const cat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts)
  const sha = (x: Uint8Array): Uint8Array => new Uint8Array(createHash('sha256').update(createHash('sha256').update(x).digest()).digest())
  const u32 = (n: number): Uint8Array => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24)
  const input = cat(new Uint8Array(32), u32(0xffffffff), Uint8Array.of(1, 0), u32(0xffffffff))
  const output = (script: Uint8Array): Uint8Array => cat(new Uint8Array(8), Uint8Array.of(script.length), script)

  function fixture(witness = true): Uint8Array {
    const reserved = new Uint8Array(32)
    const script = witness ? cat(Uint8Array.of(0x6a, 0x24, 0xaa, 0x21, 0xa9, 0xed), sha(cat(new Uint8Array(32), reserved))) : Uint8Array.of(0x51)
    const body = cat(Uint8Array.of(1), input, Uint8Array.of(1), output(script))
    const lock = u32(0)
    const tx = witness ? cat(u32(1), Uint8Array.of(0, 1), body, Uint8Array.of(1, 32), reserved, lock) : cat(u32(1), body, lock)
    const id = sha(cat(u32(1), body, lock))
    return cat(u32(1), new Uint8Array(32), id, u32(0), u32(0), u32(0), Uint8Array.of(1), tx)
  }

  test('parses bounded legacy and segwit blocks with verified roots', () => {
    for (const witness of [false, true]) {
      const block = parseRawBitcoinBlock(fixture(witness))
      expect(block.transactions).toHaveLength(1)
      expect(block.transactions[0].segwit).toBe(witness)
      expect(block.transactions[0].inputs[0].witness).toHaveLength(witness ? 1 : 0)
      const serializedSize = fixture(witness).length - 81
      expect(block.transactions[0].size).toBe(serializedSize)
      expect(block.transactions[0].weight).toBe(witness
        ? (serializedSize - 2 - 34) * 3 + serializedSize
        : serializedSize * 4)
    }
  })

  test('rejects witness tampering, merkle tampering, trailing bytes, and noncanonical count', () => {
    const witness = fixture(); witness[witness.length - 5] ^= 1
    expect(() => parseRawBitcoinBlock(witness)).toThrow('witness commitment')
    const root = fixture(); root[36] ^= 1
    expect(() => parseRawBitcoinBlock(root)).toThrow('merkle root')
    expect(() => parseRawBitcoinBlock(cat(fixture(), Uint8Array.of(0)))).toThrow('trailing')
    const noncanonical = fixture(false)
    expect(() => parseRawBitcoinBlock(cat(noncanonical.subarray(0, 80), Uint8Array.of(253, 1, 0), noncanonical.subarray(81)))).toThrow('noncanonical')
  })

  test('BIP141 coinbase witness reserved value must be a single 32-byte item', () => {
    const original = fixture()
    const witness = Uint8Array.of(1, 32, ...new Uint8Array(32))
    const position = Buffer.from(original).indexOf(Buffer.from(witness))
    expect(position).toBeGreaterThan(80)
    const malformed = cat(original.subarray(0, position), Uint8Array.of(2, 32, ...new Uint8Array(32), 0), original.subarray(position + witness.length))
    expect(() => parseRawBitcoinBlock(malformed)).toThrow('invalid coinbase witness reserved value')
  })
})

describe('Bitcoin inclusion trace', () => {
  const checkpoint = { height: 948242, hash: '00'.repeat(32) }
  const genesisHash = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f'
  const genesisRaw = '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c0101000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000'

  test('refuses invalid bounds and retarget crossing before contacting RPC', async () => {
    const rpc: BitcoinInclusionRpc = async () => { throw new Error('unexpected RPC') }
    await expect(bitcoinInclusionTrace(rpc, checkpoint, 948241, 948242)).rejects.toThrow('range')
    await expect(bitcoinInclusionTrace(rpc, { height: 2015, hash: checkpoint.hash }, 2015, 2016)).rejects.toThrow('retarget')
  })

  test('rejects checkpoint mismatch without requesting raw blocks', async () => {
    const calls: string[] = []
    const rpc = (async (method: string) => {
      calls.push(method)
      return '11'.repeat(32)
    }) as BitcoinInclusionRpc
    await expect(bitcoinInclusionTrace(rpc, checkpoint, 948242, 948242)).rejects.toThrow('checkpoint')
    expect(calls).toEqual(['getblockhash'])
  })

  test('rejects missing and malformed raw witness-bearing block data', async () => {
    const missing = (async (method: string) => {
      if (method === 'getblockhash') return checkpoint.hash
      throw new Error('RPC unavailable')
    }) as BitcoinInclusionRpc
    await expect(bitcoinInclusionTrace(missing, checkpoint, 948242, 948242)).rejects.toThrow('RPC unavailable')
    const malformed = (async (method: string) => method === 'getblockhash' ? checkpoint.hash : 'not hex') as BitcoinInclusionRpc
    await expect(bitcoinInclusionTrace(malformed, checkpoint, 948242, 948242)).rejects.toThrow('invalid raw block')
  })

  test('traces an intact mined block and fails closed on reorg or altered transaction', async () => {
    const rpc = (async (method: string) => method === 'getblock' ? genesisRaw : genesisHash) as BitcoinInclusionRpc
    expect(await bitcoinInclusionTrace(rpc, { height: 0, hash: genesisHash }, 0, 0)).toEqual([])
    const changed = (async (method: string) => method === 'getblockhash'
      ? genesisHash : `${genesisRaw.slice(0, -4)}0001`) as BitcoinInclusionRpc
    await expect(bitcoinInclusionTrace(changed, { height: 0, hash: genesisHash }, 0, 0)).rejects.toThrow()
    let checks = 0
    const reorg = (async (method: string) => method === 'getblock'
      ? genesisRaw : ++checks === 1 ? genesisHash : '11'.repeat(32)) as BitcoinInclusionRpc
    await expect(bitcoinInclusionTrace(reorg, { height: 0, hash: genesisHash }, 0, 0)).rejects.toThrow('reorg')
  })
})

describe('Bitcoin Merkle inclusion proofs (CVE-2012-2459 guards)', () => {
  const txid0 = '11'.repeat(32)
  const txid1 = '22'.repeat(32)
  const txid2 = '33'.repeat(32)

  test('single-tx block produces empty branch matching txid as Merkle root', () => {
    expect(expectedMerkleDepth(1)).toBe(0)
    const proof = buildMerkleBranch([txid0], 0)
    expect(proof.branch).toHaveLength(0)
    expect(computeMerkleRootFromBranch(txid0, 0, proof.branch)).toBe(txid0)
    expect(verifyMerkleBranch(txid0, 0, proof.branch, txid0, 1)).toBe(true)
  })

  test('odd tx count duplicates last leaf and rejects tampered sibling, bad depth, or out-of-range index', () => {
    const txids = [txid0, txid1, txid2]
    expect(expectedMerkleDepth(3)).toBe(2)

    const proof1 = buildMerkleBranch(txids, 1)
    const root1 = computeMerkleRootFromBranch(txid1, 1, proof1.branch)
    const proof2 = buildMerkleBranch(txids, 2)
    const root2 = computeMerkleRootFromBranch(txid2, 2, proof2.branch)

    expect(root1).toBe(root2)
    expect(verifyMerkleBranch(txid1, 1, proof1.branch, root1, 3)).toBe(true)
    expect(verifyMerkleBranch(txid2, 2, proof2.branch, root2, 3)).toBe(true)

    // CVE-2012-2459: duplicate tail index (txIndex >= nTx) or wrong branch depth must fail
    expect(verifyMerkleBranch(txid2, 3, proof2.branch, root2, 3)).toBe(false)
    expect(verifyMerkleBranch(txid1, 1, proof1.branch.slice(0, 1), root1, 3)).toBe(false)

    // Corrupted sibling hash fails verification
    const corrupted = proof1.branch.map((b, i) => (i === 0 ? Uint8Array.from(b, (x, j) => (j === 0 ? x ^ 1 : x)) : b))
    expect(verifyMerkleBranch(txid1, 1, corrupted, root1, 3)).toBe(false)
  })
})

describe('Taproot commit-reveal check', () => {
  const nums = Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex')
  const script = Buffer.from(`20${'11'.repeat(32)}ac00630554414349540101012168`, 'hex')
  const tagged = (tag: string, data: Uint8Array): Uint8Array => {
    const tagHash = sha256(new TextEncoder().encode(tag))
    return sha256(Uint8Array.from([...tagHash, ...tagHash, ...data]))
  }
  const leaf = tagged('TapLeaf', Uint8Array.from([0xc0, script.length, ...script]))
  const tweak = tagged('TapTweak', Uint8Array.from([...nums, ...leaf]))
  const point = secp256k1.ProjectivePoint.fromHex(Uint8Array.from([2, ...nums]))
    .add(secp256k1.ProjectivePoint.BASE.multiply(BigInt(`0x${Buffer.from(tweak).toString('hex')}`)))
  const encoded = point.toRawBytes(true)
  const previous: BitcoinTx = {
    txid: 'ab'.repeat(32), vin: [], vout: [{ value: 0.0001, scriptPubKey: { hex: `5120${Buffer.from(encoded.subarray(1)).toString('hex')}` } }],
  }
  const reveal: BitcoinTx = {
    txid: 'cd'.repeat(32),
    vin: [{ txid: previous.txid, vout: 0, txinwitness: ['11'.repeat(64), script.toString('hex'), `${encoded[0] === 3 ? 'c1' : 'c0'}${nums.toString('hex')}`] }],
    vout: [],
  }

  test('§3.1 single-leaf NUMS commit matches spent P2TR output', () => {
    expect(checkTacitCommitReveal(reveal, previous)).toBe(true)
  })

  test('§3.1 rejects wrong outpoint, output script, NUMS key, parity and leaf', () => {
    expect(checkTacitCommitReveal({ ...reveal, vin: [{ ...reveal.vin[0], txid: 'ff'.repeat(32) }] }, previous)).toBe(false)
    expect(checkTacitCommitReveal({ ...reveal, vin: [{ ...reveal.vin[0], vout: 1 }] }, previous)).toBe(false)
    expect(checkTacitCommitReveal(reveal, { ...previous, vout: [{ ...previous.vout[0], scriptPubKey: { hex: `5120${'ff'.repeat(32)}` } }] })).toBe(false)
    const original = reveal.vin[0].txinwitness!
    expect(checkTacitCommitReveal({ ...reveal, vin: [{ ...reveal.vin[0], txinwitness: [original[0], original[1], `${original[2][0] === 'c' ? 'd' : 'c'}${original[2].slice(1)}`] }] }, previous)).toBe(false)
    expect(checkTacitCommitReveal({ ...reveal, vin: [{ ...reveal.vin[0], txinwitness: [original[0], original[1], `${original[2].slice(0, -2)}00`] }] }, previous)).toBe(false)
    const changedLeaf = `${original[1].slice(0, -4)}2268`
    expect(checkTacitCommitReveal({ ...reveal, vin: [{ ...reveal.vin[0], txinwitness: [original[0], changedLeaf, original[2]] }] }, previous)).toBe(false)
  })
})

describe('reorg detection', () => {
  test('returns null when all hashes match', () => {
    const stored = [
      { height: 100, hash: 'aaa' },
      { height: 101, hash: 'bbb' },
      { height: 102, hash: 'ccc' }
    ]
    const rpc = new Map([
      [100, 'aaa'],
      [101, 'bbb'],
      [102, 'ccc']
    ])
    expect(findReorgCutoff(stored, rpc, 100, 103)).toBeNull()
  })

  test('returns first mismatched height', () => {
    const stored = [
      { height: 100, hash: 'aaa' },
      { height: 101, hash: 'bbb' },
      { height: 102, hash: 'ccc' }
    ]
    const rpc = new Map([
      [100, 'aaa'],
      [101, 'XXX'],
      [102, 'ccc']
    ])
    expect(findReorgCutoff(stored, rpc, 100, 103)).toBe(101)
  })

  test('only checks within range', () => {
    const stored = [
      { height: 100, hash: 'aaa' },
      { height: 101, hash: 'bbb' }
    ]
    const rpc = new Map([
      [100, 'XXX'],
      [101, 'bbb']
    ])
    expect(findReorgCutoff(stored, rpc, 101, 102)).toBeNull()
  })

  test('returns null when stored block not found for height', () => {
    const stored = [{ height: 100, hash: 'aaa' }]
    const rpc = new Map([[101, 'bbb']])
    expect(findReorgCutoff(stored, rpc, 100, 102)).toBeNull()
  })

  test('returns null when rpc hash missing for height', () => {
    const stored = [
      { height: 100, hash: 'aaa' },
      { height: 101, hash: 'bbb' }
    ]
    const rpc = new Map([[100, 'aaa']])
    expect(findReorgCutoff(stored, rpc, 100, 102)).toBeNull()
  })

  test('empty stored returns null', () => {
    const rpc = new Map([[100, 'aaa']])
    expect(findReorgCutoff([], rpc, 100, 101)).toBeNull()
  })
})

describe('Bitcoin RPC verbosity contract', () => {
  test('explicit verbosity distinguishes transaction capture from optional prevout evidence', async () => {
    const calls: unknown[][] = []
    const rpc: BitcoinRpcClient = async (method, params = []) => {
      calls.push([method, ...params])
      return method === 'getblockhash' ? 'ab'.repeat(32) : { height: 123, tx: [] }
    }
    await fetchVerboseBlock(rpc, 123)
    await fetchVerboseBlockWithPrevouts(rpc, 123)
    expect(calls).toEqual([
      ['getblockhash', 123], ['getblock', 'ab'.repeat(32), 2],
      ['getblockhash', 123], ['getblock', 'ab'.repeat(32), 3],
    ])
  })
})
