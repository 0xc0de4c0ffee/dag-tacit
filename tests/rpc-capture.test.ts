import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { captureRpcTx, validateRpcBlock } from '../src/validator/bitcoin.ts'
import { verifyRpcTransactionFields } from '../src/validator/bitcoin.ts'
import type { BitcoinTx } from '../src/common/index.ts'

const tx = (): BitcoinTx => ({
  txid: 'ab'.repeat(32), version: -1, locktime: 0,
  vin: [{ txid: 'cd'.repeat(32), vout: 2, sequence: 0xffffffff, txinwitness: [],
    prevout: { generated: false, height: 10, value: 0.00000001,
      scriptPubKey: { hex: '5120' + '11'.repeat(32), desc: 'rawtr(11)' } } }],
  vout: [{ value: 0, n: 0, scriptPubKey: { hex: '6a' } }],
})

test('selected RPC capture preserves exact optional field presence, prevout metadata and signed version', () => {
  const value = tx()
  const stored = captureRpcTx(value, 2, 3)
  expect(stored.tx_index).toBe(2)
  expect(stored.version).toBe(-1)
  expect(stored.fee).toBeUndefined()
  expect(stored.vin[0].prevout?.height).toBe(10)
  expect(stored.vin[0].prevout?.scriptPubKey.desc).toBe('rawtr(11)')
  expect(value.tx_index).toBeUndefined()
  expect('fee' in stored).toBe(false)
  const noPrevout = tx()
  delete noPrevout.vin[0].prevout
  expect(() => captureRpcTx(noPrevout, 2, 3)).toThrow('Missing verbosity-3 vin[0].prevout')
})

test('capture refuses forged output positions and wrong field formats', () => {
  const mismatch = tx()
  mismatch.vout[0].n = 1
  expect(() => captureRpcTx(mismatch, 2, 3)).toThrow('vout[0].n')
  const badHash = tx()
  badHash.hash = 'no'
  expect(() => captureRpcTx(badHash, 2, 3)).toThrow('wtxid hash')
  const missing = tx()
  delete missing.vin[0].sequence
  expect(() => captureRpcTx(missing, 2, 3)).toThrow('sequence')
  const invalidPrevout = tx()
  invalidPrevout.vin[0].prevout!.height = -1
  expect(() => captureRpcTx(invalidPrevout, 2, 3)).toThrow('prevout.height')
  const absentN = tx()
  delete absentN.vout[0].n
  expect(() => captureRpcTx(absentN, 2, 3)).toThrow('vout[0].n')
})

test('block capture refuses incomplete heights even with no selected carrier', () => {
  const block = { height: 100, hash: 'ff'.repeat(32), previousblockhash: 'dd'.repeat(32), time: 1778117538,
    merkleroot: 'ee'.repeat(32), version: -1, bits: '1d00ffff', nonce: 0,
    nTx: 1, tx: [tx()] }
  validateRpcBlock(block, 100)
  expect(() => validateRpcBlock({ ...block, nTx: 2 }, 100)).toThrow()
  expect(() => validateRpcBlock({ ...block, merkleroot: 'bad' }, 100)).toThrow()
  expect(() => validateRpcBlock({ ...block, bits: undefined }, 100)).toThrow()
  expect(() => validateRpcBlock({ ...block, previousblockhash: undefined }, 100)).toThrow()
  expect(() => validateRpcBlock({ ...block, time: 2 ** 32 }, 100)).toThrow()
  validateRpcBlock({ ...block, height: 0, previousblockhash: undefined }, 0)
  expect(() => validateRpcBlock({ ...block, height: 0 }, 0)).toThrow()
})

const hash = (bytes: Uint8Array): string => {
  const first = createHash('sha256').update(bytes).digest()
  return Buffer.from(createHash('sha256').update(first).digest()).reverse().toString('hex')
}
const concat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts)
const u32 = (n: number): Uint8Array => {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, n, true)
  return bytes
}

function rawRpcTx(segwit: boolean): BitcoinTx {
  const outpoint = '11'.repeat(32)
  const outputScript = `0014${'22'.repeat(20)}`
  const input = concat(Buffer.from(outpoint, 'hex').reverse(), u32(2), Uint8Array.of(0), u32(0xfffffffd))
  const output = concat(Uint8Array.of(0x22, 0x02, 0, 0, 0, 0, 0, 0), Uint8Array.of(22), Buffer.from(outputScript, 'hex'))
  const body = concat(Uint8Array.of(1), input, Uint8Array.of(1), output)
  const version = u32(2)
  const locktime = u32(0)
  const stripped = concat(version, body, locktime)
  const raw = segwit
    ? concat(version, Uint8Array.of(0, 1), body, Uint8Array.of(2, 1, 0xaa, 1, 0xbb), locktime)
    : stripped
  return {
    txid: hash(stripped), hash: hash(raw), hex: Buffer.from(raw).toString('hex'),
    version: 2, locktime: 0, size: raw.length, weight: stripped.length * 3 + raw.length,
    vin: [{ txid: outpoint, vout: 2, sequence: 0xfffffffd, scriptSig: { hex: '' },
      prevout: { value: 0.0001, scriptPubKey: { hex: '5120' + '11'.repeat(32) } },
      ...(segwit ? { txinwitness: ['aa', 'bb'] } : {}) }],
    vout: [{ n: 0, value: 546 / 1e8, scriptPubKey: { hex: outputScript } }],
  }
}

test('filtered RPC capture binds legacy and SegWit fields to serialized bytes', () => {
  for (const segwit of [false, true]) {
    const value = rawRpcTx(segwit)
    expect(captureRpcTx(value, 0, 1).tx_index).toBe(0)
    expect(() => verifyRpcTransactionFields(value)).not.toThrow()
    for (const changed of [
      { ...value, txid: 'ff'.repeat(32) },
      { ...value, hash: 'ff'.repeat(32) },
      { ...value, size: value.size! + 1 },
      { ...value, weight: value.weight! + 1 },
      { ...value, vout: [{ ...value.vout[0], value: 547 / 1e8 }] },
    ]) expect(() => captureRpcTx(changed, 0, 1)).toThrow()
    if (segwit) {
      const changed = { ...value, vin: [{ ...value.vin[0], txinwitness: ['aa', 'bc'] }] }
      expect(() => captureRpcTx(changed, 0, 1)).toThrow('field mismatch')
      const tamperedRaw = { ...value, hex: value.hex!.slice(0, -10) + 'bc' + value.hex!.slice(-8) }
      expect(() => captureRpcTx(tamperedRaw, 0, 1)).toThrow()
    }
    expect(() => captureRpcTx({ ...value, hex: value.hex!.slice(0, -2) }, 0, 1)).toThrow()
    expect(() => captureRpcTx({ ...value, hex: value.hex! + '00' }, 0, 1)).toThrow()
    expect(captureRpcTx({ ...value, hex: undefined }, 0, 1).hex).toBeUndefined()
  }
})

test('standalone raw-field verification rejects malformed transaction identity', () => {
  const value = rawRpcTx(true)
  expect(() => verifyRpcTransactionFields({ ...value, txid: 'bad' })).toThrow('transaction hash')
  expect(() => verifyRpcTransactionFields({ ...value, hash: 'bad' })).toThrow('transaction hash')
})

// ── Standalone header PoW verification ───────────────────────────────────────

import { sha256 } from '@noble/hashes/sha2'
import {
  compactBitsTarget,
  serializeBlockHeader,
  verifyBlockHeaderPow,
  MAINNET_GENESIS_BITS,
  MAINNET_POW_LIMIT,
  REGTEST_POW_LIMIT,
  powLimitForNetwork,
} from '../src/validator/bitcoin.ts'
import { processBlock } from '../src/indexer/index.ts'
import { bytesToHex, hexToBytes } from '../src/indexer/index.ts'
import type { BitcoinBlock } from '../src/common/index.ts'

const rev = (b: Uint8Array): Uint8Array => Uint8Array.from(b).reverse()
const headerHashOf = (f: { version: number; previousblockhash: string; merkleroot: string; time: number; bits: string; nonce: number }): string =>
  bytesToHex(rev(sha256(sha256(serializeBlockHeader(f)))))

/** Grind the nonce until the serialized header hash meets `target` (regtest/signet-easy only). */
function mineNonce(fields: {
  version: number; previousblockhash: string; merkleroot: string; time: number; bits: string
}, target: bigint): { nonce: number; hash: string } {
  for (let nonce = 0; nonce < 0xffffffff; nonce++) {
    const hash = headerHashOf({ ...fields, nonce })
    if (BigInt('0x' + hash) <= target) return { nonce, hash }
  }
  throw new Error('unreachable')
}

const regtestFields = () => ({
  version: 0x20000000,
  previousblockhash: '00'.repeat(32),
  merkleroot: 'ab'.repeat(32),
  time: 1733000000,
  bits: '207fffff',
})

const headerBlock = (over: Partial<BitcoinBlock>): BitcoinBlock => ({
  height: 1, hash: '00'.repeat(32), nTx: 0, tx: [],
  ...over,
} as BitcoinBlock)

test('verifyBlockHeaderPow accepts a mined regtest block and real signet genesis', () => {
  const fields = regtestFields()
  const target = compactBitsTarget(0x207fffff, powLimitForNetwork('regtest'))
  const { nonce, hash } = mineNonce(fields, target)
  const ok = verifyBlockHeaderPow(headerBlock({ ...fields, nonce, hash }), { network: 'regtest' })
  expect(ok.hash).toBe(hash)
  expect(ok.target).toBe(target)
  expect(ok.maxTarget).toBe(REGTEST_POW_LIMIT)

  // Real signet genesis block #0 (previousblockhash omitted → normalized to 32 zero bytes)
  const signet = verifyBlockHeaderPow(headerBlock({
    height: 0,
    hash: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
    merkleroot: '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b',
    version: 1,
    bits: '1e0377ae',
    time: 1598918400,
    nonce: 52613770,
  }), { network: 'signet' })
  expect(signet.hash).toBe('00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6')
  expect(signet.target).toBe(compactBitsTarget(0x1e0377ae, powLimitForNetwork('signet')))
})

test('verifyBlockHeaderPow rejects a forged block.hash', () => {
  const fields = regtestFields()
  const target = compactBitsTarget(0x207fffff, powLimitForNetwork('regtest'))
  const { nonce, hash } = mineNonce(fields, target)
  const block = headerBlock({ ...fields, nonce, hash })
  verifyBlockHeaderPow(block, { network: 'regtest' })
  expect(() => verifyBlockHeaderPow({ ...block, hash: 'ff'.repeat(32) }, { network: 'regtest' }))
    .toThrow('does not match block.hash')
})

test('verifyBlockHeaderPow enforces the mainnet minimum-difficulty floor', () => {
  // Easy-difficulty bits 0x1d00ffff (target == mainnet pow limit): valid shape, but
  // far easier than MAINNET_GENESIS_BITS * 3 → rejected by the floor.
  const fields = { ...regtestFields(), bits: '1d00ffff' }
  const hash = headerHashOf({ ...fields, nonce: 0 })
  const block = headerBlock({ ...fields, nonce: 0, hash })
  expect(() => verifyBlockHeaderPow(block, { network: 'mainnet' }))
    .toThrow('target exceeds minimum difficulty floor')
  expect(() => verifyBlockHeaderPow(block, { network: 'mainnet', referenceBits: '17021ff0' }))
    .toThrow('target exceeds minimum difficulty floor')
})

test('verifyBlockHeaderPow honors explicit referenceBits, multiplier, and maxTarget', () => {
  // referenceBits 0x1f7fffff on regtest: refTarget = 0x7fffff * 2^224.
  const refTarget = compactBitsTarget(0x1f7fffff, powLimitForNetwork('regtest'))
  const fields = { ...regtestFields(), bits: '1f7fffff' }
  const { nonce, hash } = mineNonce(fields, refTarget)
  const block = headerBlock({ ...fields, nonce, hash })

  // Within 3x of the reference target → passes.
  const ok = verifyBlockHeaderPow(block, { network: 'regtest', referenceBits: '1f7fffff', maxTargetMultiplier: 3 })
  expect(ok.maxTarget).toBe(refTarget * 3n)
  // Same fields via numeric referenceBits also pass.
  expect(verifyBlockHeaderPow(block, { network: 'regtest', referenceBits: 0x1f7fffff, maxTargetMultiplier: 3 }).maxTarget)
    .toBe(refTarget * 3n)

  // Beyond 3x: bits 0x207fffff has target 0x7fffff * 2^232 > 3 * refTarget.
  const beyondHash = headerHashOf({ ...regtestFields(), nonce: 0 })
  const beyond = headerBlock({ ...regtestFields(), nonce: 0, hash: beyondHash })
  expect(() => verifyBlockHeaderPow(beyond, { network: 'regtest', referenceBits: '1f7fffff', maxTargetMultiplier: 3 }))
    .toThrow('target exceeds minimum difficulty floor')

  // Explicit maxTarget overrides reference math entirely.
  expect(verifyBlockHeaderPow(block, { network: 'regtest', maxTarget: refTarget }).maxTarget).toBe(refTarget)
  expect(() => verifyBlockHeaderPow(block, { network: 'regtest', maxTarget: refTarget - 1n }))
    .toThrow('target exceeds minimum difficulty floor')
  expect(() => verifyBlockHeaderPow(block, { network: 'regtest', maxTarget: 0n })).toThrow(RangeError)
  expect(() => verifyBlockHeaderPow(block, { network: 'regtest', maxTarget: REGTEST_POW_LIMIT + 1n })).toThrow(RangeError)
  expect(() => verifyBlockHeaderPow(block, { network: 'regtest', referenceBits: '1f7fffff', maxTargetMultiplier: 0 })).toThrow(RangeError)

  // Real mainnet block #948242 (Tacit genesis) passes with defaults: its own bits
  // are the MAINNET_GENESIS_BITS reference, so the floor is 3x its target.
  const genesisFields = {
    version: 537042944,
    previousblockhash: '00000000000000000000aff35c2b76de19b101c09579bbdbf96415a15ef2eee1',
    merkleroot: '7a2604f9485ce8634105d0f848fcd395b3b0221441ec0e150616d2690e71465c',
    time: 1778117538,
    bits: '17021ff0',
    nonce: 1247980885,
  }
  const genesis = headerBlock({
    ...genesisFields,
    height: 948242,
    hash: '00000000000000000001faaa331b2bcbb9896e97d0c40ad2b78855a1f769b832',
  })
  const verified = verifyBlockHeaderPow(genesis)
  expect(verified.target).toBe(compactBitsTarget(MAINNET_GENESIS_BITS, MAINNET_POW_LIMIT))
  expect(verified.maxTarget).toBe(verified.target * 3n)
  // A reference harder than the block's own target with multiplier 1 puts the floor above it.
  expect(() => verifyBlockHeaderPow(genesis, { network: 'mainnet', referenceBits: '17021fef', maxTargetMultiplier: 1 }))
    .toThrow('target exceeds minimum difficulty floor')
})

test('validateRpcBlock verifyPow enforces header PoW before non-validating processBlock', () => {
  const fields = regtestFields()
  const target = compactBitsTarget(0x207fffff, powLimitForNetwork('regtest'))
  const { nonce, hash } = mineNonce(fields, target)
  const txid = 'ab'.repeat(32)
  const envelope = '20' + '11'.repeat(32) + 'ac00630554414349544c010101' + '24' + '68'
  const block: BitcoinBlock = {
    ...fields,
    height: 1,
    hash,
    nonce,
    nTx: 1,
    tx: [{
      txid, tx_index: 0, version: 2, locktime: 0, fee: 0.00002,
      vin: [{ txid: 'cd'.repeat(32), vout: 0, sequence: 0xffffffff, txinwitness: ['00', envelope],
        prevout: { value: 0.002, scriptPubKey: { hex: '5120' + '77'.repeat(32) } } }],
      vout: [{ value: 0.00198, n: 0, scriptPubKey: { hex: '5120' + '88'.repeat(32) } }],
    }],
  }
  validateRpcBlock(block, block.height, { verifyPow: { network: 'regtest' } })
  const processed = processBlock(block, 0, null)
  expect(processed).not.toBeNull()

  // A forged header hash is rejected before any indexing work.
  expect(() => validateRpcBlock({ ...block, hash: 'ff'.repeat(32) }, block.height, { verifyPow: { network: 'regtest' } }))
    .toThrow('does not match block.hash')
  // verifyPow: true defaults to mainnet → regtest-easy bits are outside its PoW limit.
  expect(() => validateRpcBlock(block, block.height, { verifyPow: true }))
    .toThrow('PoW limit')
  // A difficulty-floor rejection before processBlock: reference target (1f7fffff) * 3
  // is still far below this block's easy target (207fffff).
  expect(() => validateRpcBlock(block, block.height, {
    verifyPow: { network: 'regtest', referenceBits: '1f7fffff', maxTargetMultiplier: 3 },
  })).toThrow('minimum difficulty floor')
})
