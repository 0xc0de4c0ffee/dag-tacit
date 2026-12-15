import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { btcToSatoshis, bytesToHex, encodeNode, hexToBytes } from '../src/indexer/index.ts'
import { deriveAssetId } from '../src/validator/index.ts'
import { tacitOutputCount } from '../src/validator/index.ts'
import { parseCetchPayload, parseTPetchWirePayload, extractAssetId } from '../src/validator/index.ts'
import { TacitEnvelopeScanner } from '../src/validator/envelope.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('dag-cbor utilities', () => {
  test('converts btc JSON numbers to satoshis per Section 9', () => {
    expect(btcToSatoshis(0)).toBe(0)
    expect(btcToSatoshis(0.00000001)).toBe(1)
    expect(btcToSatoshis(0.000000004)).toBe(0)
    expect(btcToSatoshis(0.000000005)).toBe(1)
    expect(btcToSatoshis(-1)).toBe(0)
    for (const invalid of [NaN, Infinity, -Infinity, 1e20]) {
      expect(() => btcToSatoshis(invalid)).toThrow(RangeError)
    }
  })

  test('hex roundtrip preserves bytes', () => {
    const bytes = hexToBytes('000102ff')
    expect(bytesToHex(bytes)).toBe('000102ff')
  })

  test('hex conversion preserves empty and mixed-case valid input', () => {
    expect(hexToBytes('')).toEqual(new Uint8Array())
    expect(bytesToHex(hexToBytes('00aAfF'))).toBe('00aaff')
    const everyByte = Uint8Array.from({ length: 256 }, (_, i) => i)
    expect(hexToBytes(Buffer.from(everyByte).toString('hex').toUpperCase())).toEqual(everyByte)
  })

  test('hex conversion rejects odd lengths and invalid characters', () => {
    for (const hex of ['0', 'abc']) expect(() => hexToBytes(hex)).toThrow()
    for (const hex of ['0g', 'g0', 'ab0x', '12 3', '12\n34', '１２', 'ffxx', 'xxff', 'é0', '0é']) {
      expect(() => hexToBytes(hex)).toThrow()
    }
  })

  test('hex conversion rejects non-string inputs', () => {
    for (const value of [null, undefined, 0, 12, {}, ['ab'], new Uint8Array([0xab])]) {
      expect(() => hexToBytes(value as string)).toThrow()
    }
  })

  test('encodes DAG-CBOR with CID v1 dag-cbor sha2-256', () => {
    const { cid, bytes } = encodeNode({ v: 1, n: 7 })
    expect(cid).toBeInstanceOf(CID)
    expect(cid.version).toBe(1)
    expect(cid.code).toBe(0x71)
    expect(cid.multihash.code).toBe(0x12)
    expect(cid.multihash.digest.length).toBe(32)
    expect(dagCbor.decode(bytes)).toEqual({ v: 1, n: 7 })
  })
})

describe('deriveAssetId', () => {
  test('matches dapp/tacit.js assetIdFor byte order with nonzero vout', () => {
    // Reference: reverseBytes(hexToBytes(display txid)) || uint32LE(vout), then SHA-256.
    // Independently pinned digest; neither palindromic txid nor zero vout masks endian errors.
    const txid = '00112233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f'
    expect(bytesToHex(deriveAssetId(txid, 0x12345678)))
      .toBe('faec5ebeac8f43eb649307e9377b4a0c8c0e95fa20516808c8c464e1dff3218e')
  })

  test('derives FAIR asset_id matching tacitscan', () => {
    // FAIR T_PETCH at block 948488, txid c2542e7f...
    const txid = 'c2542e7fbaa8c0c9fa632d8720ebf0ba602f9cda8a4c4b1e5ca5d9e41acc4067'
    const id = deriveAssetId(txid)
    expect(bytesToHex(id)).toBe('c4a678d6d674cdd0f4a1a9df0cb5980bd1255bd0b62f8ddc886e61bd43f56b83')
  })

  test('derives unique IDs for different txids', () => {
    const id1 = deriveAssetId('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    const id2 = deriveAssetId('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    expect(bytesToHex(id1)).not.toBe(bytesToHex(id2))
  })

  test('uses vout=0 by default', () => {
    const txid = '0000000000000000000000000000000000000000000000000000000000000000'
    const v0 = deriveAssetId(txid, 0)
    const v1 = deriveAssetId(txid, 1)
    expect(bytesToHex(v0)).not.toBe(bytesToHex(v1))
  })
})

describe('tacitOutputCount', () => {
  test('does not invent notes from incomplete CETCH or PMINT bytes', () => {
    expect(tacitOutputCount(0x21, new Uint8Array(100))).toBe(0)
    expect(tacitOutputCount(0x28, new Uint8Array(100))).toBe(0)
  })

  test('BURN counts only complete outputs with an exact proof length', () => {
    const p = new Uint8Array(106 + 41 * 4 + 2)
    p[0] = 0x25
    p[105] = 4
    expect(tacitOutputCount(0x25, p)).toBe(4)
    expect(tacitOutputCount(0x25, p.slice(0, -1))).toBe(0)
  })

  test('CXFER counts exact decoded output pairs', () => {
    const p = new Uint8Array(98 + 41 * 2 + 2)
    p[0] = 0x23
    p[97] = 2
    expect(tacitOutputCount(0x23, p)).toBe(2)
    expect(tacitOutputCount(0x23, p.slice(0, -1))).toBe(0)
  })

  test('T_PETCH returns 0', () => {
    expect(tacitOutputCount(0x27, new Uint8Array(50))).toBe(0)
  })

  test('T_SLOT_BURN returns 0', () => {
    expect(tacitOutputCount(0x44, new Uint8Array(50))).toBe(0)
  })

  test('T_CBTC_TAC_TOP_UP returns 0', () => {
    expect(tacitOutputCount(0x59, new Uint8Array(50))).toBe(0)
  })

  test('T_AXFER validates its input count and exact output framing', () => {
    const p = new Uint8Array(99 + 41 * 8 + 2)
    p[0] = 0x26
    p[33] = 1
    p[98] = 8
    expect(tacitOutputCount(0x26, p)).toBe(8)
    p[33] = 0
    expect(tacitOutputCount(0x26, p)).toBe(0)
  })

  test('reserved cBTC.tac lien byte creates no indexed asset output', () => {
    expect(tacitOutputCount(0x4A, new Uint8Array(100))).toBe(0)
  })

  test('T_CXFER_BOUND counts exact decoded output pairs after chain binding', () => {
    const p = new Uint8Array(130 + 41 * 4 + 2)
    p[0] = 0x39
    p[129] = 4
    expect(tacitOutputCount(0x39, p)).toBe(4)
    expect(tacitOutputCount(0x39, p.slice(0, -1))).toBe(0)
  })

  test('unknown opcode returns 0', () => {
    expect(tacitOutputCount(0xFF, new Uint8Array(100))).toBe(0)
  })
})

describe('parseTPetchWirePayload', () => {
  const scanner = new TacitEnvelopeScanner()

  test('parses FAIR T_PETCH payload from block 948488', () => {
    const block = JSON.parse(readFileSync(resolve(__dirname, 'fixtures', 'fixture-948488.json'), 'utf8'))
    const observation = scanner.scan(block.tx[0]).observations.find(item => item.opcodeByte === 0x27)
    expect(observation).toBeDefined()
    const r = parseTPetchWirePayload(observation!.payload)
    expect(r).not.toBeNull()
    expect(r!.ticker).toBe('FAIR')
    expect(r!.decimals).toBe(0)
    expect(r!.cap_amount).toBe('21000000')
    expect(r!.mint_limit).toBe('100')
    expect(r!.mintStartHeight).toBe(0)
    expect(r!.mintEndHeight).toBe(0)
    expect(r!.imageUri).toContain('bafybei')
  })

  test('rejects short payload', () => {
    expect(parseTPetchWirePayload(new Uint8Array([0x27]))).toBeNull()
  })

  test('rejects zero cap', () => {
    const p = new Uint8Array(50)
    p[0] = 0x27
    p[1] = 1 // ticker len
    p[2] = 0x41 // 'A'
    p[3] = 0 // decimals
    // cap_amount = 0
    const r = parseTPetchWirePayload(p)
    expect(r).toBeNull()
  })
})

describe('asset payload image framing', () => {
  const txid = 'ab'.repeat(32)
  const cetch = new Uint8Array([0x21, 1, 65, 0, ...new Uint8Array(33), ...new Uint8Array(8), 0, 0, ...new Uint8Array(32)])
  const petch = new Uint8Array(1 + 1 + 1 + 1 + 8 + 8 + 4 + 4)
  petch.set([0x27, 1, 65, 0])
  petch[4] = 10
  petch[12] = 2
  const parseC = (bytes: Uint8Array) => parseCetchPayload(txid, bytes, 1, 1)
  const frame = (base: Uint8Array, image: Uint8Array, declared = image.length) =>
    new Uint8Array([...base, declared & 255, declared >> 8, ...image])

  test('CETCH requires length and exactly the declared image bytes (max 256)', () => {
    expect(parseC(frame(new Uint8Array([0x23, ...cetch.slice(1)]), new Uint8Array()))).toBeNull()
    expect(parseC(cetch)).toBeNull()
    expect(parseC(frame(cetch, new Uint8Array()))?.image_uri).toBe('')
    expect(parseC(frame(cetch, new Uint8Array([65])))?.image_uri).toBe('A')
    expect(parseC(frame(cetch, new Uint8Array(256)))?.image_uri).toHaveLength(256)
    for (const bytes of [new Uint8Array([...cetch, 0]), frame(cetch, new Uint8Array(), 1),
      frame(cetch, new Uint8Array([65]), 0), frame(cetch, new Uint8Array(257))]) {
      expect(parseC(bytes)).toBeNull()
    }
  })

  test('PETCH requires length and rejects truncated, trailing, oversized images', () => {
    expect(parseTPetchWirePayload(frame(new Uint8Array([0x23, ...petch.slice(1)]), new Uint8Array()))).toBeNull()
    expect(parseTPetchWirePayload(petch)).toBeNull()
    expect(parseTPetchWirePayload(frame(petch, new Uint8Array()))?.imageUri).toBe('')
    expect(parseTPetchWirePayload(frame(petch, new Uint8Array([65])))?.imageUri).toBe('A')
    for (const bytes of [new Uint8Array([...petch, 0]), frame(petch, new Uint8Array(), 1),
      frame(petch, new Uint8Array([65]), 0), frame(petch, new Uint8Array(257))]) {
      expect(parseTPetchWirePayload(bytes)).toBeNull()
    }
  })

  test('asset metadata rejects malformed UTF-8 without replacement characters', () => {
    for (const [base, parse] of [
      [cetch, parseC],
      [petch, parseTPetchWirePayload],
    ] as const) {
      const badTicker = base.slice()
      badTicker[2] = 0xff
      expect(parse(frame(badTicker, new Uint8Array()))).toBeNull()
      expect(parse(frame(base, Uint8Array.of(0xff)))).toBeNull()
    }
  })

  test('PETCH rejects a nonzero mint end at or before its start', () => {
    const bytes = frame(petch, new Uint8Array())
    const view = new DataView(bytes.buffer)
    view.setUint32(20, 100, true)
    view.setUint32(24, 100, true)
    expect(parseTPetchWirePayload(bytes)).toBeNull()
    view.setUint32(24, 101, true)
    expect(parseTPetchWirePayload(bytes)).not.toBeNull()
    // Zero start is a sentinel resolved against etch height by the indexer.
    view.setUint32(20, 0, true)
    view.setUint32(24, 1, true)
    expect(parseTPetchWirePayload(bytes)).not.toBeNull()
  })

  test('lossless PETCH wire decoder retains full-width u64 amounts', () => {
    const bytes = frame(petch, new Uint8Array())
    const view = new DataView(bytes.buffer)
    view.setBigUint64(4, 1n << 53n, true)
    view.setBigUint64(12, 1n << 53n, true)
    expect(parseTPetchWirePayload(bytes)?.cap_amount).toBe('9007199254740992')
    expect(parseTPetchWirePayload(bytes)?.mint_limit).toBe('9007199254740992')
    const padded = new Uint8Array(bytes.length + 5)
    padded.set(bytes, 3)
    expect(parseTPetchWirePayload(padded.subarray(3, 3 + bytes.length))).toEqual(parseTPetchWirePayload(bytes))
    expect(JSON.parse(JSON.stringify(parseTPetchWirePayload(bytes))).cap_amount).toBe('9007199254740992')
    view.setBigUint64(4, 0xffffffffffffffffn, true)
    view.setBigUint64(12, 1n, true)
    expect(parseTPetchWirePayload(bytes)?.cap_amount).toBe('18446744073709551615')
    view.setBigUint64(12, 2n, true)
    expect(parseTPetchWirePayload(bytes)).toBeNull()
  })

  test('asset IDs come only from documented single-asset prefixes', () => {
    for (const opcode of [0x21, 0x27, 0x2d, 0x2e, 0x2f, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x38, 0x3a, 0x3b, 0x3e, 0x43, 0x44, 0x45, 0x46, 0x47, 0x49, 0x50, 0x5f, 0x67, 0x68, 0x69, 0x6e]) {
      expect(extractAssetId(new Uint8Array([opcode, ...new Uint8Array(64)]))).toBeNull()
    }
    for (const opcode of [0x22, 0x23, 0x24, 0x25, 0x26, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x37, 0x3c, 0x3d, 0x5b, 0x5c, 0x65, 0x66, 0x6c, 0x6d]) {
      expect(extractAssetId(new Uint8Array([opcode, ...new Uint8Array(32).fill(7)])))
        .toEqual(new Uint8Array(32).fill(7))
    }
    const bound = new Uint8Array(65)
    bound[0] = 0x39
    bound.fill(0xbb, 33)
    expect(extractAssetId(bound)).toEqual(new Uint8Array(32).fill(0xbb))
    expect(extractAssetId(new Uint8Array([0x24, ...new Uint8Array(31)]))).toBeNull()
  })
})
