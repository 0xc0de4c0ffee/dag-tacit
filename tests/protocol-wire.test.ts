import { describe, expect, test } from 'bun:test'
import { decodeCetch, parseCetchPayload } from '../src/validator/index.ts'
import { decodeMint } from '../src/validator/wire.ts'
import { decodeBurn } from '../src/validator/wire.ts'
import { decodePmint } from '../src/validator/wire.ts'
import { decodeTransfer, decodeBoundTransfer } from '../src/validator/wire.ts'
import { atomicAssetInputPositions, decodeAtomicTransfer, decodeAtomicVariableTransfer } from '../src/validator/wire.ts'
import { decodePreauthBid } from '../src/validator/wire.ts'
import { decodeDrop } from '../src/validator/wire.ts'
import { decodeDclaim } from '../src/validator/wire.ts'
import { decodeLpUnbond } from '../src/validator/wire.ts'
import {
  decodeLpAddWire, decodeLpRemoveWire, decodeSwapBatchWire, decodeProtocolFeeClaimWire,
  decodeSwapVarWire, decodeSwapRouteWire, decodeFarmInitWire, decodeLpBondWire,
  decodeLpHarvestWire, decodeFarmRefundWire,
} from '../src/validator/wire.ts'
import { decodeBridgeBurn, decodeBtcCall, decodeCbtcLock, decodeCbtcRedeem, decodeCrossoutMint } from '../src/validator/wire.ts'
import { decodeBtcAggregate, decodeBtcShield, decodeBtcSpend } from '../src/validator/wire.ts'
import { decodeTacitOperation } from '../src/validator/index.ts'
import { outputCandidates } from '../src/validator/index.ts'
import { tacitOutputCount } from '../src/validator/index.ts'
import { hexToBytes } from '../src/indexer/index.ts'
import { parseAggregate as parseAggregateUpstream, parseShield as parseShieldUpstream, parseSpend as parseSpendUpstream } from '../tacit-spec/worker/src/btc-shielded-pool.js'

const u8 = (...parts: (number | Uint8Array)[]): Uint8Array => {
  const arrays = parts.map(p => typeof p === 'number' ? Uint8Array.of(p) : p)
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
  let offset = 0
  for (const a of arrays) { out.set(a, offset); offset += a.length }
  return out
}
const bytes = (n: number, fill = 1): Uint8Array => new Uint8Array(n).fill(fill)
const le16 = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff)

function vector(opcode: number, widths: number[]): Uint8Array {
  const out = new Uint8Array(1 + widths.reduce((a, b) => a + b, 0))
  out[0] = opcode
  let offset = 1
  widths.forEach((width, i) => { out.fill(i + 1, offset, offset + width); offset += width })
  return out
}

describe('operation dispatcher & cross-family framing', () => {
  const cetch = (overrides: { ticker?: string; decimals?: number; img?: Uint8Array; trailing?: number } = {}): Uint8Array => {
    const ticker = new TextEncoder().encode(overrides.ticker ?? 'TEST')
    const img = overrides.img ?? new Uint8Array()
    return u8(0x21, ticker.length, ticker, overrides.decimals ?? 8, bytes(33), bytes(8),
      le16(0), bytes(32), le16(img.length), img,
      ...(overrides.trailing ? [bytes(overrides.trailing)] : []))
  }
  const mint = (trailing = 0): Uint8Array =>
    u8(0x24, bytes(32), bytes(32), bytes(33), bytes(8), le16(0), bytes(64), ...(trailing ? [bytes(trailing)] : []))
  const transfer = (opcode: number, n: number, trailing = 0): Uint8Array =>
    u8(opcode, ...(opcode === 0x39 ? [bytes(32)] : []), bytes(32), bytes(64), n,
      ...Array.from({ length: n }, () => u8(bytes(33), bytes(8))), le16(0),
      ...(trailing ? [bytes(trailing)] : []))

  test('T_CETCH, T_MINT, T_CXFER / T_CXFER_BOUND layout & dispatcher', () => {
    expect(decodeCetch(cetch())?.ticker).toBe('TEST')
    expect(decodeCetch(cetch({ ticker: '' }))).toBeNull()
    expect(decodeCetch(cetch({ ticker: 'x'.repeat(17) }))).toBeNull()
    expect(decodeCetch(cetch({ decimals: 9 }))).toBeNull()
    expect(decodeCetch(cetch({ img: new Uint8Array(257) }))).toBeNull()
    expect(decodeCetch(cetch({ trailing: 1 }))).toBeNull()

    expect(decodeMint(mint())?.assetId.length).toBe(32)
    expect(decodeMint(mint())?.issuerSig.length).toBe(64)
    expect(decodeMint(mint(1))).toBeNull()
    expect(decodeMint(mint().subarray(0, 100))).toBeNull()

    for (const n of [1, 2, 4, 8]) {
      expect(decodeTransfer(transfer(0x23, n))?.outputs.length).toBe(n)
      expect(decodeBoundTransfer(transfer(0x39, n))?.outputs.length).toBe(n)
    }
    expect(decodeTransfer(transfer(0x23, 3))).toBeNull()
    expect(decodeTransfer(transfer(0x23, 1, 1))).toBeNull()
    expect(decodeBoundTransfer(transfer(0x39, 1))?.targetChainBinding.length).toBe(32)

    expect(decodeTacitOperation(cetch())?.kind).toBe('etch')
    expect(decodeTacitOperation(mint())?.kind).toBe('mint')
    expect(decodeTacitOperation(transfer(0x23, 2))?.kind).toBe('transfer')
    expect(decodeTacitOperation(transfer(0x22, 2))?.kind).toBe('transfer')
    expect(decodeTacitOperation(transfer(0x39, 1))?.kind).toBe('bound-transfer')
    expect(decodeTacitOperation(transfer(0x23, 3))).toBeNull()
    expect(decodeTacitOperation(Uint8Array.of(0xfe))).toBeNull()
    const petch = u8(0x27, 1, 65, 0, 2, bytes(7, 0), 1, bytes(7, 0), bytes(10, 0))
    expect(decodeTacitOperation(petch)?.kind).toBe('petch')
    expect(decodeTacitOperation(petch.slice(0, -1))).toBeNull()
  })

  test('issuance and transfer dispatch reject every truncated prefix, trailing byte, and proof overrun', () => {
    for (const payload of [cetch(), mint(), transfer(0x22, 1), transfer(0x23, 2), transfer(0x39, 4)]) {
      const decoded = decodeTacitOperation(payload)
      expect(decoded).not.toBeNull()
      for (let length = 0; length < payload.length; length++)
        expect(decodeTacitOperation(payload.subarray(0, length))).toBeNull()
      expect(decodeTacitOperation(u8(payload, 0))).toBeNull()
      const padded = u8(0xff, payload, 0xff)
      expect(decodeTacitOperation(padded.subarray(1, -1))).toEqual(decoded)
    }
    for (const [payload, offset] of [
      [cetch(), 48], [mint(), 106], [transfer(0x22, 1), 139],
      [transfer(0x23, 2), 180], [transfer(0x39, 1), 171],
    ] as const) {
      for (const length of [1, 0xffff]) {
        const wrong = payload.slice()
        wrong[offset] = length & 255
        wrong[offset + 1] = length >>> 8
        expect(decodeTacitOperation(wrong)).toBeNull()
      }
    }
  })
})

describe('etch, mint, pmint, burn wire', () => {
  test('SPEC §3.4 CETCH exact ticker, proof, authority and image framing yields output zero', () => {
    const etch = (proofSize: number, image: Uint8Array = new Uint8Array()): Uint8Array => {
      const b = new Uint8Array(1 + 1 + 4 + 1 + 33 + 8 + 2 + proofSize + 32 + 2 + image.length)
      b.set([0x21, 4, 0x54, 0x45, 0x53, 0x54, 8], 0)
      b.fill(0x33, 7, 40)
      b.fill(0x44, 40, 48)
      b[48] = proofSize & 255; b[49] = proofSize >> 8
      b.fill(0x55, 50, 50 + proofSize)
      b.fill(0x66, 50 + proofSize, 82 + proofSize)
      b[82 + proofSize] = image.length & 255; b[83 + proofSize] = image.length >> 8
      b.set(image, 84 + proofSize)
      return b
    }
    for (const size of [0, 1, 256]) {
      const b = etch(size, new TextEncoder().encode('ipfs://cid'))
      const decoded = decodeCetch(b)
      expect(decoded?.ticker).toBe('TEST')
      expect(decoded?.decimals).toBe(8)
      expect(decoded?.commitment).toEqual(new Uint8Array(33).fill(0x33))
      expect(decoded?.amountCt).toEqual(new Uint8Array(8).fill(0x44))
      expect(decoded?.rangeproof).toEqual(new Uint8Array(size).fill(0x55))
      expect(decoded?.mintAuthority).toEqual(new Uint8Array(32).fill(0x66))
      expect(decoded?.imageUri).toBe('ipfs://cid')
      expect(outputCandidates(b)).toEqual([{ vout: 0, role: 'asset-note' }])
      expect(parseCetchPayload('ab'.repeat(32), b, 948242, 1)?.ticker).toBe('TEST')
    }
    const valid = etch(2, Uint8Array.of(65))
    const badTicker = valid.slice(); badTicker[2] = 0xff
    const badImage = valid.slice(); badImage[86] = 0xff
    const wrongProof = valid.slice(); wrongProof[48] = 3
    for (const wire of [badTicker, badImage, wrongProof, valid.slice(0, -1), Uint8Array.of(...valid, 0), Uint8Array.of(0x22, ...valid.slice(1))]) {
      expect(decodeCetch(wire)).toBeNull()
      expect(outputCandidates(wire)).toEqual([])
    }
  })

  test('SPEC §3.4 T_MINT consumes proof length before the final 64-byte issuer signature', () => {
    const mkMint = (proofLength: number): Uint8Array => {
      const b = new Uint8Array(108 + proofLength + 64)
      b[0] = 0x24; b.fill(0x11, 1, 33); b.fill(0x22, 33, 65); b.fill(0x33, 65, 98); b.fill(0x44, 98, 106)
      b[106] = proofLength & 255; b[107] = proofLength >> 8
      b.fill(0x55, 108, 108 + proofLength); b.fill(0x66, 108 + proofLength)
      return b
    }
    for (const size of [0, 1, 256]) {
      const b = mkMint(size)
      const decoded = decodeMint(b)
      expect(decoded?.assetId).toEqual(new Uint8Array(32).fill(0x11))
      expect(decoded?.issuerSig).toEqual(new Uint8Array(64).fill(0x66))
      expect(outputCandidates(b)).toEqual([{ vout: 0, role: 'asset-note' }])
      const padded = new Uint8Array(b.length + 3); padded.set(b, 2)
      expect(decodeMint(padded.subarray(2, 2 + b.length))).toEqual(decoded)
    }
    const valid = mkMint(3)
    const wrong = valid.slice(); wrong[106] = 4
    for (const b of [valid.slice(0, 107), valid.slice(0, -1), wrong, Uint8Array.of(...valid, 0), Uint8Array.of(0x25, ...valid.slice(1))]) {
      expect(decodeMint(b)).toBeNull()
      expect(outputCandidates(b)).toEqual([])
    }
  })

  test('SPEC §3.4 fair-launch PMINT has exact public amount and blinding fields', () => {
    const mkPmint = (): Uint8Array => {
      const b = new Uint8Array(138)
      b[0] = 0x28; b.fill(0x11, 1, 33); b.fill(0x22, 33, 65); b.fill(0x33, 65, 98)
      new DataView(b.buffer).setBigUint64(98, 0xffffffffffffffffn, true)
      b.fill(0x44, 106, 138)
      return b
    }
    const wire = mkPmint()
    expect(decodeTacitOperation(wire)?.kind).toBe('pmint')
    expect(decodePmint(wire)).toEqual({
      assetId: new Uint8Array(32).fill(0x11), etchTxid: new Uint8Array(32).fill(0x22),
      commitment: new Uint8Array(33).fill(0x33), amount: 0xffffffffffffffffn, blinding: new Uint8Array(32).fill(0x44),
    })
    expect(outputCandidates(wire)).toEqual([{ vout: 0, role: 'asset-note' }])
    const zeroAmount = wire.slice(); zeroAmount.fill(0, 98, 106)
    const zeroBlinding = wire.slice(); zeroBlinding.fill(0, 106)
    for (const bad of [zeroAmount, zeroBlinding, wire.slice(0, -1), Uint8Array.of(...wire, 0), Uint8Array.of(0x27, ...wire.slice(1))]) {
      expect(decodePmint(bad)).toBeNull()
      expect(outputCandidates(bad)).toEqual([])
    }
  })

  test('SPEC §3.4 burn has no proof when N=0 and exact aggregated proof framing when N>0', () => {
    const mkBurn = (n: 0 | 1 | 2 | 4 | 8, proofLength = 3): Uint8Array => {
      const b = new Uint8Array(106 + 41 * n + (n ? 2 + proofLength : 0))
      b[0] = 0x25; b.fill(0x11, 1, 33)
      const view = new DataView(b.buffer)
      view.setBigUint64(33, 0xffffffffffffffffn, true)
      b.fill(0x22, 41, 105); b[105] = n
      for (let i = 0; i < n; i++) {
        b.fill(i + 1, 106 + 41 * i, 139 + 41 * i)
        b.fill(0xa0 + i, 139 + 41 * i, 147 + 41 * i)
      }
      if (n) { view.setUint16(106 + 41 * n, proofLength, true); b.fill(0x55, 108 + 41 * n) }
      return b
    }
    for (const n of [0, 1, 2, 4, 8] as const) {
      const wire = mkBurn(n)
      expect(decodeTacitOperation(wire)?.kind).toBe('burn')
      const decoded = decodeBurn(wire)
      expect(decoded?.burnedAmount).toBe(0xffffffffffffffffn)
      expect(decoded?.outputs).toHaveLength(n)
      expect(decoded?.rangeproof).toEqual(n ? new Uint8Array(3).fill(0x55) : null)
      expect(outputCandidates(wire)).toEqual(Array.from({ length: n }, (_, vout) => ({ vout, role: 'asset-note' })))
    }
    const zero = mkBurn(0); const two = mkBurn(2)
    const wrong = two.slice(); wrong[188] = 4
    const invalidN = two.slice(); invalidN[105] = 3
    for (const wire of [Uint8Array.of(...zero, 0), zero.slice(0, -1), two.slice(0, -1), wrong, invalidN]) {
      expect(decodeBurn(wire)).toBeNull()
      expect(outputCandidates(wire)).toEqual([])
    }
  })
})

describe('transfers, bound transfers, atomic trades & bids wire', () => {
  test('plain and bound transfers share N/output/proof framing', () => {
    const mkPayload = (op: 0x22 | 0x23 | 0x39, n: 1 | 2 | 4 | 8, proofLength = 3): Uint8Array => {
      const start = op === 0x39 ? 33 : 1
      const nOffset = start + 32 + 64
      const b = new Uint8Array(nOffset + 1 + n * 41 + 2 + proofLength)
      b[0] = op
      if (op === 0x39) b.fill(0x77, 1, 33)
      b.fill(0x11, start, start + 32); b.fill(0x22, start + 32, nOffset); b[nOffset] = n
      for (let i = 0; i < n; i++) {
        const offset = nOffset + 1 + i * 41
        b.fill(i + 1, offset, offset + 33); b.fill(0xa0 + i, offset + 33, offset + 41)
      }
      const lenOff = nOffset + 1 + n * 41
      b[lenOff] = proofLength & 255; b[lenOff + 1] = proofLength >> 8; b.fill(0xcc, lenOff + 2)
      return b
    }
    for (const op of [0x22, 0x23, 0x39] as const) {
      for (const n of [1, 2, 4, 8] as const) {
        const wire = mkPayload(op, n)
        const decoded = op === 0x39 ? decodeBoundTransfer(wire) : decodeTransfer(wire)
        expect(decoded?.outputs).toHaveLength(n)
        expect(outputCandidates(wire)).toEqual(Array.from({ length: n }, (_, vout) => ({ vout, role: 'asset-note' })))
      }
      const good = mkPayload(op, 2)
      const nOffset = op === 0x39 ? 129 : 97
      const invalidN = good.slice(); invalidN[nOffset] = 3
      for (const bad of [invalidN, good.slice(0, nOffset), good.slice(0, -1), Uint8Array.of(...good, 0), Uint8Array.of(op)]) {
        expect(op === 0x39 ? decodeBoundTransfer(bad) : decodeTransfer(bad)).toBeNull()
        expect(outputCandidates(bad)).toEqual([])
      }
    }

    const bound = new Uint8Array(33 + 32 + 64 + 1 + 41 + 2)
    bound[0] = 0x39; bound[129] = 1
    bound.set(hexToBytes(`02${'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'}`), 130)
    expect(tacitOutputCount(0x39, bound)).toBe(1)
    expect(tacitOutputCount(0x39, bound.slice(0, -1))).toBe(0)
    expect(decodeBoundTransfer(bound)?.outputs.length).toBe(1)
  })

  test('SPEC §3.5 atomic transfers (0x26/0x3C) and variable trades (0x37/0x3D)', () => {
    const trade = (opcode: 0x26 | 0x3c, assetInputs: number, n: number): Uint8Array => {
      const b = new Uint8Array(99 + 41 * n + 2 + 3)
      b[0] = opcode; b.fill(0x11, 1, 33); b[33] = assetInputs; b.fill(0x22, 34, 98); b[98] = n
      for (let i = 0; i < n; i++) { b.fill(i + 1, 99 + 41 * i, 132 + 41 * i); b.fill(0x44, 132 + 41 * i, 140 + 41 * i) }
      b[99 + 41 * n] = 3; b.fill(0x55, 101 + 41 * n)
      return b
    }
    for (const opcode of [0x26, 0x3c] as const) {
      for (const n of [1, 2, 4, 8]) {
        const wire = trade(opcode, 1, n)
        expect(decodeTacitOperation(wire)?.kind).toBe('atomic-transfer')
        expect(decodeAtomicTransfer(wire)?.outputs).toHaveLength(n)
        expect(atomicAssetInputPositions(wire, 4)).toEqual([1])
        expect(atomicAssetInputPositions(wire, 1)).toBeNull()
      }
    }
    expect(atomicAssetInputPositions(trade(0x26, 2, 1), 5)).toEqual([1, 2])
    expect(atomicAssetInputPositions(trade(0x26, 2, 1), 2)).toBeNull()

    for (const op of [0x37, 0x3d]) {
      const wire = trade(0x26, 1, 2); wire[0] = op
      expect(decodeTacitOperation(wire)?.kind).toBe('variable-transfer')
      expect(decodeAtomicVariableTransfer(wire)?.opcode).toBe(op)
      expect(outputCandidates(wire)).toEqual([{ vout: 0, role: 'asset-note' }, { vout: 2, role: 'asset-note' }])
      const twoIn = wire.slice(); twoIn[33] = 2
      expect(decodeAtomicVariableTransfer(twoIn)).toBeNull()
    }
  })

  test('SPEC §3.5 preauth bids (0x5B/0x5C)', () => {
    const bid = (op: 0x5b | 0x5c, n: 1 | 2): Uint8Array => {
      const nOffset = (op === 0x5b ? 34 + 97 : 34 + 134) + 64
      const b = new Uint8Array(nOffset + 1 + 33 + (n === 2 ? 41 : 0) + 2 + 3)
      b[0] = op; b.fill(0x11, 1, 33); b[33] = 1
      if (op === 0x5c) {
        const view = new DataView(b.buffer)
        view.setBigUint64(91, 10n, true); view.setBigUint64(107, 2n, true); b[167] = 8
      }
      b.fill(0x22, nOffset - 64, nOffset); b[nOffset] = n; b.fill(0x33, nOffset + 1, nOffset + 34)
      if (n === 2) { b.fill(0x44, nOffset + 34, nOffset + 67); b.fill(0x55, nOffset + 67, nOffset + 75) }
      const proofOffset = nOffset + 34 + (n === 2 ? 41 : 0)
      b[proofOffset] = 3; b.fill(0x66, proofOffset + 2)
      return b
    }
    for (const op of [0x5b, 0x5c] as const) {
      for (const n of [1, 2] as const) {
        const wire = bid(op, n)
        expect(decodeTacitOperation(wire)?.kind).toBe('preauth-bid')
        expect(decodePreauthBid(wire)?.inlineContext).toHaveLength(op === 0x5b ? 97 : 134)
        expect(tacitOutputCount(op, wire)).toBe(n)
        expect(outputCandidates(wire)).toEqual(Array.from({ length: n }, (_, vout) => ({ vout, role: 'asset-note' })))
      }
      const valid = bid(op, 2)
      const nOffset = op === 0x5b ? 195 : 232
      const invalidN = valid.slice(); invalidN[nOffset] = 3
      expect(decodePreauthBid(invalidN)).toBeNull()
      if (op === 0x5c) {
        for (const mutate of [
          (wire: Uint8Array) => { new DataView(wire.buffer).setBigUint64(107, 0n, true) },
          (wire: Uint8Array) => { new DataView(wire.buffer).setBigUint64(107, 11n, true) },
          (wire: Uint8Array) => { wire[167] = 33 },
        ]) {
          const malformed = valid.slice(); mutate(malformed)
          expect(decodePreauthBid(malformed)).toBeNull()
        }
        for (const prefix of [0, 91, 99, 107, 115, 167, 168, 232]) {
          expect(decodePreauthBid(valid.subarray(0, prefix))).toBeNull()
        }
        const proofOverrun = valid.slice()
        new DataView(proofOverrun.buffer).setUint16(nOffset + 1 + 33 + 41, 0xffff, true)
        expect(decodePreauthBid(proofOverrun)).toBeNull()
      }
    }
  })
})

describe('cross-chain bridge, drop, dclaim, lp-unbond & btc-pool wire', () => {
  test('fixed-size cross-chain layouts and 0x2B bridge burn vs legacy drop', () => {
    const cases = [
      { opcode: 0x65, widths: [32, 32, 32, 32, 32], decode: decodeCrossoutMint },
      { opcode: 0x66, widths: [32, 4, 32, 32, 32, 32, 32], decode: decodeCbtcLock },
      { opcode: 0x67, widths: [32, 4, 8, 64], decode: decodeCbtcRedeem },
      { opcode: 0x68, widths: [20, 20, 32, 32, 32, 64], decode: decodeBtcCall },
    ]
    for (const { opcode, widths, decode } of cases) {
      const b = vector(opcode, widths)
      expect(decode(b as never)).not.toBeNull()
      expect(decode(b.slice(0, -1) as never)).toBeNull()
      expect(decode(Uint8Array.from([...b, 0]) as never)).toBeNull()
      b[0] = 0xff
      expect(decode(b as never)).toBeNull()
    }

    const redeem = vector(0x67, [32, 4, 8, 64])
    redeem.set([0x78, 0x56, 0x34, 0x12], 33)
    redeem.set([1, 0, 0, 0, 0, 0, 0, 0x80], 37)
    expect(decodeCbtcRedeem(redeem)?.valueSats).toBe(0x8000000000000001n)
    expect(decodeCbtcRedeem(redeem)?.lockVout).toBe(0x12345678)

    const bridge = new Uint8Array(161); bridge[0] = 0x2b
    expect(decodeBridgeBurn(bridge)).not.toBeNull()
    expect(decodeDrop(bridge)).toBeNull()
    expect(decodeTacitOperation(bridge)?.kind).toBe('bridge-burn')
    expect(tacitOutputCount(0x2b, bridge)).toBe(0)

    const reclaim = new Uint8Array(177); reclaim[0] = 0x2b
    new DataView(reclaim.buffer).setBigUint64(33, 100n, true); reclaim[145] = 1
    expect(decodeDrop(reclaim)?.kind).toBe('reclaim')
    expect(decodeBridgeBurn(reclaim)).toBeNull()
    expect(outputCandidates(reclaim)).toEqual([{ vout: 0, role: 'asset-note' }])
  })

  test('legacy DCLAIM & LP_UNBOND', () => {
    const claim = (witness: Uint8Array): Uint8Array => {
      const b = new Uint8Array(140 + witness.length)
      b[0] = 0x2c; b.fill(0x11, 1, 33); b.fill(0x22, 33, 65); b.fill(0x33, 65, 98)
      const view = new DataView(b.buffer)
      view.setBigUint64(98, 2n, true); b.fill(0x44, 106, 138); view.setUint16(138, witness.length, true)
      b.set(witness, 140)
      return b
    }
    const open = claim(new Uint8Array())
    expect(decodeTacitOperation(open)?.kind).toBe('dclaim')
    expect(decodeDclaim(open)?.witness).toBeNull()
    expect(outputCandidates(open)).toEqual([{ vout: 0, role: 'asset-note' }])

    const unbond = new Uint8Array(217); unbond[0] = 0x36
    new DataView(unbond.buffer).setBigUint64(97, 8n, true)
    expect(decodeTacitOperation(unbond)?.kind).toBe('lp-unbond')
    expect(decodeLpUnbond(unbond)?.shares).toBe(8n)
    expect(outputCandidates(unbond)).toEqual([{ vout: 1, role: 'asset-note' }])
    expect(tacitOutputCount(0x36, unbond)).toBe(0)
  })

  test('Bitcoin native shielded pool (0x6C/0x6D/0x6E)', () => {
    const z = (n: number): Uint8Array => new Uint8Array(n)
    const join = (...parts: Uint8Array[]): Uint8Array => u8(...parts)
    const generatorPoint = Uint8Array.of(0x02, ...hexToBytes('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'))
    const field = Uint8Array.of(...z(31), 1)
    const le32 = (n: number): Uint8Array => {
      const b = new Uint8Array(4)
      new DataView(b.buffer).setUint32(0, n, true)
      return b
    }
    const boundary = join(generatorPoint, z(792))
    const shield = join(Uint8Array.of(0x6c), z(32), Uint8Array.of(1, 1), field, generatorPoint, z(24),
      boundary, z(64), Uint8Array.of(2, 0), Uint8Array.of(7, 8))
    const spend = join(Uint8Array.of(0x6d), z(32), le32(0x12345678), z(36), Uint8Array.of(1), field,
      Uint8Array.of(0, 1), le32(3), z(32), boundary,
      Uint8Array.of(1), le32(4), Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), z(32),
      Uint8Array.of(2, 0), Uint8Array.of(7, 8))
    const agg = Uint8Array.of(0x6e, 1, 1, 1, 0, 42)

    expect(decodeTacitOperation(shield)?.kind).toBe('btc-shield')
    expect(decodeTacitOperation(spend)?.kind).toBe('btc-spend')
    expect(decodeTacitOperation(agg)?.kind).toBe('btc-aggregate')
    expect(decodeBtcShield(shield).proof).toEqual(Uint8Array.of(7, 8))
    expect(decodeBtcSpend(spend).hAnchor).toBe(0x12345678)
    expect(decodeBtcAggregate(agg).proof).toEqual(Uint8Array.of(42))

    expect(() => decodeBtcShield(shield.slice(0, -1))).toThrow()
    expect(() => decodeBtcSpend(spend.slice(0, -1))).toThrow()
    expect(() => decodeBtcAggregate(agg.slice(0, -1))).toThrow()

    // Spec structural checks: field elements and compressed points must be canonical.
    const zeroLeaf = shield.slice(); zeroLeaf.fill(0, 35, 67)
    expect(() => decodeBtcShield(zeroLeaf)).toThrow('output leaf')
    const badPk = shield.slice(); badPk.set(Uint8Array.of(0x04, ...z(32)), 67)
    expect(() => decodeBtcShield(badPk)).toThrow('compressed point')
    const zeroNf = spend.slice(); zeroNf.fill(0, 74, 106)
    expect(() => decodeBtcSpend(zeroNf)).toThrow('nullifier')
    expect(decodeTacitOperation(zeroLeaf)).toBeNull()

    // Parity with the pinned upstream parsers (not just hand-written vectors).
    const upstreamShield = parseShieldUpstream(shield) as {
      asset: Uint8Array; nIn: number; outputs: unknown; boundary: unknown
      body: Uint8Array; kernelSig: Uint8Array; proof: Uint8Array
    } | null
    const oursShield = decodeBtcShield(shield)
    if (!upstreamShield) throw new Error('upstream parseShield rejected valid shield vector')
    expect({ asset: upstreamShield.asset, nIn: upstreamShield.nIn, outputs: upstreamShield.outputs,
      boundary: upstreamShield.boundary, body: upstreamShield.body,
      kernelSig: upstreamShield.kernelSig, proof: upstreamShield.proof }).toEqual({
      asset: oursShield.asset, nIn: oursShield.nIn, outputs: oursShield.outputs,
      boundary: oursShield.boundary, body: oursShield.body,
      kernelSig: oursShield.kernelSig, proof: oursShield.proof,
    })
    const upstreamSpend = parseSpendUpstream(spend) as {
      asset: Uint8Array; hAnchor: number; bind: unknown; nullifiers: unknown; outputs: unknown
      exit: unknown; want: unknown; body: Uint8Array; proof: Uint8Array
    } | null
    const oursSpend = decodeBtcSpend(spend)
    if (!upstreamSpend) throw new Error('upstream parseSpend rejected valid spend vector')
    expect({ asset: upstreamSpend.asset, hAnchor: upstreamSpend.hAnchor, bind: upstreamSpend.bind,
      nullifiers: upstreamSpend.nullifiers, outputs: upstreamSpend.outputs, exit: upstreamSpend.exit,
      want: upstreamSpend.want, body: upstreamSpend.body, proof: upstreamSpend.proof }).toEqual({
      asset: oursSpend.asset, hAnchor: oursSpend.hAnchor, bind: null,
      nullifiers: oursSpend.nullifiers, outputs: oursSpend.outputs, exit: oursSpend.exit,
      want: oursSpend.want, body: oursSpend.body, proof: oursSpend.proof,
    })
    const upstreamAgg = parseAggregateUpstream(agg) as {
      kind: string; wrap: number; n: number; proof: Uint8Array
    } | null
    const oursAgg = decodeBtcAggregate(agg)
    if (!upstreamAgg) throw new Error('upstream parseAggregate rejected valid aggregate vector')
    expect({ kind: upstreamAgg.kind, wrap: upstreamAgg.wrap, n: upstreamAgg.n, proof: upstreamAgg.proof })
      .toEqual({ kind: oursAgg.kind, wrap: oursAgg.wrap, n: oursAgg.n, proof: oursAgg.proof })
    for (const bad of [zeroLeaf, badPk, shield.slice(0, -1)]) expect(parseShieldUpstream(bad)).toBeNull()
    for (const bad of [zeroNf, spend.slice(0, -1)]) expect(parseSpendUpstream(bad)).toBeNull()
    expect(parseAggregateUpstream(agg.slice(0, -1))).toBeNull()
  })
})


describe('§3.5 live AMM and farm wire decoders', () => {
  const point = Uint8Array.of(0x02, ...hexToBytes('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'))
  const badPoint = Uint8Array.of(0x04, ...new Uint8Array(32))
  const z = (n: number): Uint8Array => new Uint8Array(n)
  const le32 = (n: number): Uint8Array => {
    const out = new Uint8Array(4)
    new DataView(out.buffer).setUint32(0, n, true)
    return out
  }
  const le64 = (n: bigint | number): Uint8Array => {
    const out = new Uint8Array(8)
    new DataView(out.buffer).setBigUint64(0, BigInt(n), true)
    return out
  }
  const le128 = (n: bigint): Uint8Array => {
    const out = new Uint8Array(16)
    for (let i = 0; i < 16; i++) { out[i] = Number(n & 0xffn); n >>= 8n }
    return out
  }
  const signed64 = (negative = false, magnitude = 5n): Uint8Array => u8(negative ? 1 : 0, le64(magnitude))
  const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)

  const lpAdd = (variant: 0 | 1): Uint8Array => {
    const head = u8(0x2d, variant, bytes(32, 0xa0), bytes(32, 0xb0), le64(1000), le64(2000), le64(1400),
      point, bytes(32, 0xc0), bytes(169, 0xd0), bytes(64, 0xe0), bytes(64, 0xf0), bytes(32, 0x11))
    const tail = u8(le32(999999), bytes(32, 0x21), bytes(32, 0x22))
    if (variant === 0) return u8(head, tail)
    const vk = utf8('bafy-vk'), ceremony = utf8('bafy-ceremony'), meta = utf8('ipfs://pool')
    return u8(head, le16(25), vk.length, vk, ceremony.length, ceremony,
      0, 0, 0, z(33), le16(0), meta.length, meta, 0, tail)
  }
  const lpRemove = (proofLength = 3): Uint8Array =>
    u8(0x2e, bytes(32, 0xa0), bytes(32, 0xb0), le64(50), le64(100), le64(75),
      point, bytes(32, 0xc0), bytes(169, 0xd0), point, bytes(32, 0xc1), bytes(169, 0xd1),
      bytes(64, 0xe0), bytes(32, 0x21), bytes(32, 0x22), le16(proofLength), bytes(proofLength, 0x77))
  const protocolFeeClaim = (): Uint8Array =>
    u8(0x31, bytes(32, 0xa0), point, le32(20), le64(77), point, bytes(32, 0x21), bytes(64, 0xe0))
  const swapVar = (change = false, proofLength = 3): Uint8Array =>
    u8(0x32, bytes(32, 0xa0), 0, le64(10), le64(20), le64(3), le64(2), le64(9), le64(4), le64(1), le64(0),
      0, le32(999), point, point, change ? point : z(33), point, bytes(32, 0x21),
      le16(proofLength), bytes(proofLength, 0x55), bytes(64, 0xe0), bytes(64, 0xf0))
  const swapRoute = (nHops = 2): Uint8Array => u8(0x33, nHops,
    bytes(32, 0xa0), bytes(32, 0xb0), le64(7), le32(999), point,
    ...Array.from({ length: nHops }, (_, i) => u8(bytes(32, 0x30 + i), i % 2, le16(30), le64(10), le64(20), le64(3), le64(4))),
    bytes(32, 0x44), le32(2), point, point, bytes(32, 0x21), le16(3), bytes(3, 0x55), bytes(64, 0xe0), bytes(64, 0xf0))
  const swapBatch = (n = 2, arbiter = false): Uint8Array => u8(0x2f,
    bytes(32, 0xa0), bytes(32, 0xb0), n, signed64(false, 11n), signed64(true, 13n),
    bytes(32, 0xc0), bytes(32, 0xd0), le16(25), le64(1), le64(2), point, point, bytes(32, 0x31), bytes(32, 0x32),
    ...(arbiter ? [le32(500), bytes(32, 0x66), 1, 0, bytes(64, 0x67)] : []),
    ...Array.from({ length: n }, (_, i) => u8(i % 2, point, point, bytes(32, 0x40 + i), bytes(169, 0x50 + i),
      le64(10 + i), le64(i), le32(600 + i), bytes(64, 0x60 + i))),
    ...Array.from({ length: n }, (_, i) => u8(point, bytes(32, 0x70 + i), bytes(169, 0x80 + i), le16(2), bytes(2, 0x90 + i))),
    le16(2), bytes(2, 0x99), 3, utf8('uri'))
  const farmInit = (proofLength = 1): Uint8Array =>
    u8(0x34, bytes(32, 0xa0), bytes(32, 0xa1), point, bytes(32, 0xb0), le64(1000), le64(2), le32(10), le32(100),
      z(33), le16(proofLength), bytes(proofLength, 0x55), bytes(64, 0xe0), bytes(64, 0xf0),
      le32(999), bytes(32, 0x21), bytes(32, 0x22))
  const lpBond = (proofLength = 1): Uint8Array =>
    u8(0x35, bytes(32, 0xa0), point, le64(500), le128(7n), le32(300), bytes(32, 0xb0), bytes(32, 0xb1), z(33),
      le16(proofLength), bytes(proofLength, 0x55), bytes(64, 0xe0), bytes(64, 0xf0),
      le32(999), bytes(32, 0x21), bytes(32, 0x22))
  const lpHarvest = (): Uint8Array =>
    u8(0x3b, bytes(32, 0xa0), bytes(36, 0xa1), point, le128(8n), le32(300), le64(9), bytes(32, 0xb0),
      bytes(32, 0xb1), bytes(32, 0xb2), bytes(32, 0xb3), le64(500), le128(6n), bytes(64, 0xe0))
  const farmRefund = (): Uint8Array =>
    u8(0x3e, bytes(32, 0xa0), point, le64(9), le32(300), bytes(32, 0xb0), bytes(64, 0xe0))

  test('all ten decoders accept exact live layouts and dispatch to typed operations', () => {
    const cases = [
      [lpAdd(0), 'lp-add'], [lpRemove(), 'lp-remove'], [swapBatch(), 'swap-batch'],
      [protocolFeeClaim(), 'protocol-fee-claim'], [swapVar(), 'swap-var'], [swapRoute(), 'swap-route'],
      [farmInit(), 'farm-init'], [lpBond(), 'lp-bond'], [lpHarvest(), 'lp-harvest'], [farmRefund(), 'farm-refund'],
    ] as const
    for (const [payload, kind] of cases) {
      expect(decodeTacitOperation(payload)?.kind).toBe(kind)
      expect(decodeTacitOperation(u8(payload, 0))).toBeNull()
      expect(decodeTacitOperation(payload.slice(0, -1))).toBeNull()
    }
    expect(decodeLpAddWire(lpAdd(0))?.variant).toBe(0)
    expect(decodeLpAddWire(lpAdd(1))?.feeBps).toBe(25)
    expect(decodeLpRemoveWire(lpRemove())?.proof).toEqual(bytes(3, 0x77))
    expect(decodeSwapBatchWire(swapBatch())?.receipts).toHaveLength(2)
    expect(decodeSwapBatchWire(swapBatch(1, true), true)?.arbiterBlock?.thresholdM).toBe(1)
    expect(decodeSwapBatchWire(swapBatch(1, true), false)).toBeNull()
    expect(decodeTacitOperation(swapBatch(1, true), { swapBatchHasArbiter: true })?.kind).toBe('swap-batch')
    expect(decodeProtocolFeeClaimWire(protocolFeeClaim())?.claimAmount).toBe(77n)
    expect(decodeSwapVarWire(swapVar(true))?.cChangeOrSentinel).toEqual(point)
    expect(decodeSwapRouteWire(swapRoute())?.hops).toHaveLength(2)
    expect(decodeFarmInitWire(farmInit())?.rewardTotal).toBe(1000n)
    expect(decodeLpBondWire(lpBond())?.entryAccPerShare).toBe(7n)
    expect(decodeLpHarvestWire(lpHarvest())?.exitAccPerShare).toBe(8n)
    expect(decodeFarmRefundWire(farmRefund())?.refundAmount).toBe(9n)
  })

  test('truncations, trailing bytes, invalid points and size bounds fail closed', () => {
    const payloads = [lpAdd(0), lpAdd(1), lpRemove(), swapBatch(), protocolFeeClaim(), swapVar(), swapRoute(),
      farmInit(), lpBond(), lpHarvest(), farmRefund()]
    const decoders = [decodeLpAddWire, decodeLpAddWire, decodeLpRemoveWire, decodeSwapBatchWire,
      decodeProtocolFeeClaimWire, decodeSwapVarWire, decodeSwapRouteWire, decodeFarmInitWire,
      decodeLpBondWire, decodeLpHarvestWire, decodeFarmRefundWire]
    payloads.forEach((payload, i) => {
      expect(decoders[i]!(payload)).not.toBeNull()
      expect(decoders[i]!(payload.slice(0, -1))).toBeNull()
      expect(decoders[i]!(u8(payload, 0))).toBeNull()
    })
    for (const payload of [lpAdd(0), lpRemove(), protocolFeeClaim(), swapVar(), swapRoute(), farmInit(), lpBond(), lpHarvest(), farmRefund()]) {
      for (let length = 0; length < payload.length; length++) {
        expect(decodeTacitOperation(payload.subarray(0, length))).toBeNull()
      }
    }

    const invalidRouteN = swapRoute().slice(); invalidRouteN[1] = 5
    const invalidSwapDirection = swapVar().slice(); invalidSwapDirection[33] = 2
    const invalidBatchN = swapBatch().slice(); invalidBatchN[65] = 17
    const invalidBatchSign = swapBatch().slice(); invalidBatchSign[66] = 2
    const highFee = protocolFeeClaim().slice()
    new DataView(highFee.buffer).setUint32(66, 5000, true)
    expect(decodeSwapRouteWire(invalidRouteN)).toBeNull()
    expect(decodeSwapVarWire(invalidSwapDirection)).toBeNull()
    expect(decodeSwapBatchWire(invalidBatchN)).toBeNull()
    expect(decodeSwapBatchWire(invalidBatchSign)).toBeNull()
    // claim fee_bps is an uncapped wire u32; structural decode preserves the value
    expect(decodeProtocolFeeClaimWire(highFee)?.feeBps).toBe(5000)

    const badPubkey = swapVar().slice(); badPubkey.set(badPoint, 103)
    const badRoutePoint = swapRoute().slice(); badRoutePoint.set(badPoint, 78)
    const badClaimPoint = protocolFeeClaim().slice(); badClaimPoint.set(badPoint, 33)
    expect(decodeSwapVarWire(badPubkey)).toBeNull()
    expect(decodeSwapRouteWire(badRoutePoint)).toBeNull()
    expect(decodeProtocolFeeClaimWire(badClaimPoint)).toBeNull()

    const hugeProof = swapVar().slice()
    new DataView(hugeProof.buffer).setUint16(267, 0xffff, true)
    expect(decodeSwapVarWire(hugeProof)).toBeNull()
    const cappedPool = lpAdd(1).slice()
    const vkLengthOffset = 484 + 2
    cappedPool[vkLengthOffset] = 65
    expect(decodeLpAddWire(cappedPool)).toBeNull()
    const reservedCapability = lpAdd(1).slice()
    reservedCapability[reservedCapability.length - 69] = 0x04
    expect(decodeLpAddWire(reservedCapability)).toBeNull()
  })

  test('wire-derived canonical AMM/Farm output positions and asset candidates', () => {
    expect(outputCandidates(lpAdd(0))).toEqual([
      { vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }])
    expect(outputCandidates(lpAdd(1))).toEqual([
      { vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' },
      { vout: 2, role: 'asset-note' }, { vout: 3, role: 'asset-note' }])
    expect(outputCandidates(lpRemove())).toEqual([
      { vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }])
    expect(outputCandidates(swapBatch())).toEqual([
      { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' },
      { vout: 3, role: 'asset-note' }, { vout: 4, role: 'asset-note' }])
    expect(outputCandidates(protocolFeeClaim())).toEqual([{ vout: 0, role: 'asset-note' }])
    expect(outputCandidates(swapVar(true))).toEqual([
      { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }, { vout: 3, role: 'asset-note' }])
    expect(outputCandidates(swapVar(false))).toEqual([
      { vout: 1, role: 'asset-note' }, { vout: 3, role: 'asset-note' }])
    expect(outputCandidates(swapRoute())).toEqual([
      { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }])
    for (const payload of [farmInit(), lpBond(), lpHarvest(), farmRefund()]) {
      expect(outputCandidates(payload)).toEqual([{ vout: 1, role: 'asset-note' }])
    }
  })
})
