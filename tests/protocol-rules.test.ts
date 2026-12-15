import { describe, expect, test } from 'bun:test'
import { secp256k1 } from '@noble/curves/secp256k1'
import { classifyOpcodeAcceptance as classify } from '../src/validator/rules.ts'
import { extractAssetId } from '../src/validator/index.ts'
import { assetOutputWire } from '../src/validator/index.ts'
import { outputCandidates } from '../src/validator/index.ts'
import { candidateAssetAssociation } from '../src/validator/index.ts'
import { bn254ClosureDecision } from '../src/validator/rules.ts'
import { tacitOutputCount } from '../src/validator/index.ts'
import { decodeEthCall } from '../src/validator/wire.ts'
import { assessExternal, captured, decoded, type VerifiedCheck } from '../src/validator/rules.ts'
import { selectPoolCarrierRecords } from '../src/validator/index.ts'
import type { CarrierRecord } from '../src/validator/index.ts'
import { deriveAssetId } from '../src/validator/index.ts'
import { describeOpcode, opcodeFamily } from '../src/validator/wire.ts'
import { inspectOpcodePayload } from '../src/validator/rules.ts'

describe('opcode acceptance classification', () => {
  test('assigned opcodes remain pending without an external consensus check', () => {
    for (const byte of [0x39, 0x6d, 0x21, 0x29, 0x3d, 0x60]) {
      expect(classify(byte).archival).toBe('assigned-but-unchecked')
      expect(classify(byte).state).toBe('pending')
    }
  })

  test('reserved and unassigned bytes cannot become checked by a flag', () => {
    expect(classify(0x49)).toMatchObject({ archival: 'reserved', state: 'unsupported' })
    expect(classify(0x49, true).state).toBe('unsupported')
    expect(classify(0x50)).toMatchObject({ archival: 'unknown/free', state: 'unsupported' })
    expect(classify(0x6f, true).state).toBe('unsupported')
  })

  test('external check is provenance, not a claim of acceptance', () => {
    expect(classify(0x6d, true).state).toBe('checked-by-external-consensus')
    expect(classify(0x39, true).state).toBe('checked-by-external-consensus')
  })

  test('opcode input is exactly one byte', () => {
    for (const byte of [-1, 256, 1.5, NaN]) {
      expect(() => classify(byte)).toThrow(RangeError)
    }
  })
})

describe('asset IDs, outputs, and candidate associations', () => {
  test('asset IDs come from opcode-specific positions, not arbitrary message headers', () => {
    const bound = new Uint8Array(65)
    bound[0] = 0x39
    bound.fill(0xaa, 1, 33)
    bound.fill(0xbb, 33)
    expect(extractAssetId(bound)).toEqual(new Uint8Array(32).fill(0xbb))
    expect(extractAssetId(Uint8Array.of(0x27, ...new Uint8Array(60)))).toBeNull()
    expect(extractAssetId(Uint8Array.of(0x67, ...new Uint8Array(108)))).toBeNull()
    expect(extractAssetId(Uint8Array.of(0x49, ...new Uint8Array(50)))).toBeNull()
    expect(extractAssetId(Uint8Array.of(0x65, ...new Uint8Array(160)))).toEqual(new Uint8Array(32))
  })

  test('variable atomic outputs follow the kernel, and map to interleaved vouts', () => {
    for (const opcode of [0x37, 0x3d]) {
      const wire = new Uint8Array(99 + 82 + 2)
      wire[0] = opcode
      wire[33] = 1
      wire[98] = 2
      wire.fill(0x11, 99, 132)
      wire.fill(0x22, 132, 140)
      wire.fill(0x33, 140, 173)
      wire.fill(0x44, 173, 181)
      expect(assetOutputWire(wire)).toEqual([
        { vout: 0, commitment: new Uint8Array(33).fill(0x11), encryptedAmount: new Uint8Array(8).fill(0x22) },
        { vout: 2, commitment: new Uint8Array(33).fill(0x33), encryptedAmount: new Uint8Array(8).fill(0x44) },
      ])
      expect(outputCandidates(wire)).toEqual([
        { vout: 0, role: 'asset-note' }, { vout: 2, role: 'asset-note' },
      ])
      wire[33] = 0
      expect(assetOutputWire(wire)).toBeNull()
      expect(outputCandidates(wire)).toEqual([])
    }
  })

  test('PMINT public amount is not encryptedAmount and malformed framing has no outputs', () => {
    const wire = new Uint8Array(138)
    wire[0] = 0x28
    wire.fill(0x33, 65, 98)
    new DataView(wire.buffer).setBigUint64(98, 300n, true)
    wire[106] = 1
    expect(assetOutputWire(wire)).toEqual([
      { vout: 0, commitment: new Uint8Array(33).fill(0x33), encryptedAmount: null },
    ])
    expect(outputCandidates(wire)).toEqual([{ vout: 0, role: 'asset-note' }])
    expect(assetOutputWire(wire.slice(0, -1))).toBeNull()
    expect(outputCandidates(wire.slice(0, -1))).toEqual([])
  })

  const txid = '12'.repeat(32)

  test('etch candidates require reveal identity and output index', () => {
    const cetch = new Uint8Array(81)
    cetch.set([0x21, 1, 0x41, 8])
    const petch = new Uint8Array(30)
    petch.set([0x27, 1, 0x41, 8])
    new DataView(petch.buffer).setBigUint64(4, 10n, true)
    new DataView(petch.buffer).setBigUint64(12, 2n, true)
    for (const wire of [cetch, petch]) {
      expect(candidateAssetAssociation(wire.slice(0, -1), txid).candidate).toBeNull()
      expect(candidateAssetAssociation(wire).candidate).toBeNull()
      expect(candidateAssetAssociation(wire, txid, 2).candidate).toEqual(deriveAssetId(txid, 2))
      expect(candidateAssetAssociation(wire, txid, -1).candidate).toBeNull()
    }
  })

  test('documented fields are candidates, not acceptance', () => {
    for (const [op, size, offset] of [[0x39, 173, 33], [0x2b, 161, 1], [0x65, 161, 1], [0x66, 197, 1]]) {
      const bytes = new Uint8Array(size!)
      bytes[0] = op!
      bytes.fill(0xab, offset!, offset! + 32)
      if (op === 0x39) bytes[129] = 1
      const result = candidateAssetAssociation(bytes)
      expect(result.candidate).toEqual(new Uint8Array(32).fill(0xab))
      expect(result.reason).toContain('not protocol accepted')
    }
  })

  test('ambiguous and truncated layouts do not yield an asset', () => {
    const malformedBound = new Uint8Array(173)
    malformedBound[0] = 0x39
    malformedBound.fill(0xab, 33, 65)
    malformedBound[129] = 3
    for (const bytes of [new Uint8Array(160).fill(0x2b), Uint8Array.of(0x39, 1), malformedBound,
      Uint8Array.of(0x65, 1), Uint8Array.of(0x66, 1), Uint8Array.of(0x67, ...new Uint8Array(108)),
      Uint8Array.of(0x49, ...new Uint8Array(100))]) {
      expect(candidateAssetAssociation(bytes).candidate).toBeNull()
    }
  })

  test('new imports get asset IDs from exact transfer and mint wires, not arbitrary 32-byte prefixes', () => {
    const transfer = new Uint8Array(98 + 41 + 2)
    transfer[0] = 0x23
    transfer.fill(0xab, 1, 33)
    transfer[97] = 1
    expect(candidateAssetAssociation(transfer).candidate).toEqual(new Uint8Array(32).fill(0xab))
    expect(candidateAssetAssociation(transfer.slice(0, -1)).candidate).toBeNull()
    const mint = new Uint8Array(172)
    mint[0] = 0x24
    mint.fill(0xcd, 33, 65)
    const mintAsset = deriveAssetId('cd'.repeat(32), 0)
    mint.set(mintAsset, 1)
    expect(candidateAssetAssociation(mint).candidate).toEqual(mintAsset)
    expect(candidateAssetAssociation(mint.slice(0, -1)).candidate).toBeNull()
    mint[1] ^= 1
    expect(candidateAssetAssociation(mint).candidate).toBeNull()
    const pmint = new Uint8Array(138)
    pmint[0] = 0x28
    pmint.set(mintAsset, 1)
    pmint.fill(0xcd, 33, 65)
    pmint[98] = 1
    pmint[106] = 1
    expect(candidateAssetAssociation(pmint).candidate).toEqual(mintAsset)
    pmint[1] ^= 1
    expect(candidateAssetAssociation(pmint).candidate).toBeNull()
    for (const opcode of [0x2d, 0x32, 0x33, 0x36, 0x6c, 0x6d]) {
      const unknown = new Uint8Array(200)
      unknown[0] = opcode
      unknown.fill(0xab, 1, 33)
      expect(candidateAssetAssociation(unknown).candidate).toBeNull()
    }
  })

  test('AMM wire asset association is vout-aware and never invents LP/farm assets', () => {
    const point = secp256k1.ProjectivePoint.BASE.toRawBytes(true)
    const z = (n: number): Uint8Array => new Uint8Array(n)
    const le16 = (n: number): Uint8Array => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b }
    const le32 = (n: number): Uint8Array => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }
    const le64 = (n: bigint): Uint8Array => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b }
    const join = (...parts: (number | Uint8Array)[]): Uint8Array => {
      const arrays = parts.map(part => typeof part === 'number' ? Uint8Array.of(part) : part)
      const out = new Uint8Array(arrays.reduce((n, part) => n + part.length, 0))
      let offset = 0
      for (const part of arrays) { out.set(part, offset); offset += part.length }
      return out
    }
    const assetA = new Uint8Array(32).fill(0xa0), assetB = new Uint8Array(32).fill(0xb0)

    const remove = join(0x2e, assetA, assetB, le64(50n), le64(100n), le64(75n),
      point, z(32), z(169), point, z(32), z(169), z(64), z(32), z(32), le16(1), Uint8Array.of(1))
    expect(candidateAssetAssociation(remove).candidate).toEqual(assetA)
    expect(candidateAssetAssociation(remove, undefined, 1).candidate).toEqual(assetB)
    expect(candidateAssetAssociation(remove, undefined, 2).candidate).toBeNull()

    const hop = join(z(32), 0, le16(30), le64(1n), le64(2n), le64(3n), le64(4n))
    const route = join(0x33, 2, assetA, assetB, le64(7n), le32(99), point, hop, hop,
      z(32), le32(2), point, point, z(32), le16(1), Uint8Array.of(1), z(64), z(64))
    expect(candidateAssetAssociation(route, undefined, 1).candidate).toEqual(assetB)
    expect(candidateAssetAssociation(route, undefined, 2).candidate).toEqual(assetA)
    expect(candidateAssetAssociation(route).candidate).toBeNull()
    expect(candidateAssetAssociation(route, undefined, 3).candidate).toBeNull()

    const intent = join(0, point, point, z(32), z(169), le64(1n), le64(0n), le32(9), z(64))
    const receipt = join(point, z(32), z(169), le16(1), Uint8Array.of(1))
    const batch = join(0x2f, assetA, assetB, 1, Uint8Array.of(0), le64(1n), Uint8Array.of(0), le64(2n),
      z(32), z(32), le16(20), le64(0n), le64(0n), point, point, z(32), z(32),
      intent, receipt, le16(1), Uint8Array.of(2), 0)
    expect(candidateAssetAssociation(batch, undefined, 1).candidate).toEqual(assetB)
    expect(candidateAssetAssociation(batch, undefined, 2).candidate).toEqual(assetA)

    const init = join(0x34, z(32), z(32), point, assetA, le64(1n), le64(1n), le32(1), le32(2),
      z(33), le16(1), Uint8Array.of(1), z(64), z(64), le32(3), z(32), z(32))
    expect(candidateAssetAssociation(init, undefined, 1).candidate).toEqual(assetA)
    expect(candidateAssetAssociation(init).candidate).toBeNull()
    expect(candidateAssetAssociation(route.slice(0, -1)).candidate).toBeNull()
    expect(candidateAssetAssociation(batch, undefined, 3).candidate).toBeNull()
  })

  test('Bitcoin shielded-pool wires expose their exact 32-byte asset field (0x6C/0x6D)', () => {
    const z = (n: number): Uint8Array => new Uint8Array(n)
    const join = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
      let offset = 0
      for (const part of parts) { out.set(part, offset); offset += part.length }
      return out
    }
    const asset = new Uint8Array(32).fill(0x77)
    const point = secp256k1.ProjectivePoint.BASE.toRawBytes(true)
    const field = Uint8Array.of(...z(31), 1)
    const output = join(field, point, z(24))
    const boundary = join(point, z(792))
    // 0x6C: asset | nIn | nOut | outputs(89B) | boundary(825B) | kernelSig(64B) | u16 proof
    const shield = join(Uint8Array.of(0x6c), asset, Uint8Array.of(1, 1), output, boundary, z(64), Uint8Array.of(2, 0), Uint8Array.of(7, 8))
    // 0x6D: asset | hAnchor u32 | bind(36B) | nullifiers | outputs(89B) | hasExit | hasWant | u16 proof
    const spend = join(Uint8Array.of(0x6d), asset, z(4), z(36), Uint8Array.of(1), field, Uint8Array.of(1), output, Uint8Array.of(0, 0), Uint8Array.of(2, 0), Uint8Array.of(9, 9))

    for (const payload of [shield, spend]) {
      const result = candidateAssetAssociation(payload)
      expect(result.candidate).toEqual(asset)
      expect(result.reason).toContain('not protocol accepted')
    }

    for (const op of [0x6c, 0x6d]) {
      const malformed = new Uint8Array(200)
      malformed[0] = op
      const result = candidateAssetAssociation(malformed)
      expect(result.candidate).toBeNull()
      expect(result.reason).toBe('Malformed Bitcoin shielded-pool wire shape')
    }

    expect(candidateAssetAssociation(Uint8Array.of(0x67, ...new Uint8Array(108)))).toEqual({
      candidate: null,
      reason: 'T_CBTC_REDEEM has no asset field',
    })
  })

  test('candidate roles are wire-derived and never imply credit', () => {
    expect(outputCandidates(Uint8Array.of(0x65, ...new Uint8Array(160)))).toEqual([
      { vout: 0, role: 'asset-note' },
    ])
    expect(outputCandidates(Uint8Array.of(0x65, ...new Uint8Array(159)))).toEqual([])
    expect(outputCandidates(Uint8Array.of(0x49, ...new Uint8Array(200)))).toEqual([])
    expect(outputCandidates(Uint8Array.of(0x6D, ...new Uint8Array(100)))).toEqual([])
    const transfer = new Uint8Array(130 + 41 * 2 + 2)
    transfer[0] = 0x39
    transfer[129] = 2
    expect(outputCandidates(transfer)).toEqual([
      { vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' },
    ])
    const join = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
      let offset = 0
      for (const part of parts) { out.set(part, offset); offset += part.length }
      return out
    }
    const point = secp256k1.ProjectivePoint.BASE.toRawBytes(true)
    const field = Uint8Array.of(...new Uint8Array(31), 1)
    const boundary = join(point, new Uint8Array(792))
    const exitVout = new Uint8Array(4)
    new DataView(exitVout.buffer).setUint32(0, 7, true)
    const spend = join(Uint8Array.of(0x6d), new Uint8Array(32), new Uint8Array(4), new Uint8Array(36),
      Uint8Array.of(1), field, Uint8Array.of(0, 1), exitVout, new Uint8Array(32), boundary,
      Uint8Array.of(0, 0, 0))
    expect(outputCandidates(spend)).toEqual([{ vout: 7, role: 'pool-exit' }])
  })
})

describe('governance closure & bridge rules', () => {
  const claim = 'ab'.repeat(32)
  const rule = { h1: 1000, h2: 2008, e1: 55, crossOutClaimIds: new Set([claim]) }

  test('BN254 closure changes interpretation, never archival capture', () => {
    for (const op of [0x29, 0x2d, 0x6c])
      expect(bn254ClosureDecision(999, op, rule).status).toBe('not-active')
    for (const op of [0x29, 0x2d, 0x6c])
      expect(bn254ClosureDecision(1000, op, rule)).toEqual({ status: 'blocked', reason: 'new-value' })
    for (const op of [0x2a, 0x2e, 0x2f, 0x60, 0x62, 0x63, 0x64, 0x6d, 0x6e])
      expect(bn254ClosureDecision(2007, op, rule).status).toBe('not-blocked-by-closure')
    for (const op of [0x29, 0x2a, 0x2d, 0x2e, 0x2f, 0x60, 0x62, 0x63, 0x64, 0x65, 0x6c, 0x6d, 0x6e])
      expect(bn254ClosureDecision(2008, op, rule)).toEqual({ status: 'blocked', reason: 'closed' })
    expect(bn254ClosureDecision(1000, 0x65, rule, claim.toUpperCase()).status).toBe('not-blocked-by-closure')
    expect(bn254ClosureDecision(1000, 0x65, rule, 'cd'.repeat(32))).toEqual({ status: 'blocked', reason: 'unlisted-cross-out' })
    expect(bn254ClosureDecision(1000, 0x65, rule)).toEqual({ status: 'pending', reason: 'cross-out-claim-id' })
    expect(bn254ClosureDecision(2008, 0x01, rule).status).toBe('not-blocked-by-closure')
    expect(bn254ClosureDecision(2008, 0xff, rule).status).toBe('not-blocked-by-closure')
  })

  test('rejects inconsistent unpublished closure parameters', () => {
    expect(() => bn254ClosureDecision(1000, 0x29, { ...rule, h2: 2009 })).toThrow(RangeError)
  })

  test('bridge burn and legacy drop share byte 0x2B but not output layout', () => {
    expect(tacitOutputCount(0x2B, new Uint8Array(161))).toBe(0)
    const reclaim = new Uint8Array(177)
    reclaim[0] = 0x2b
    new DataView(reclaim.buffer).setBigUint64(33, 2n, true)
    reclaim[145] = 1
    expect(tacitOutputCount(0x2B, reclaim)).toBe(1)
    new DataView(reclaim.buffer).setBigUint64(41, 1n, true)
    expect(tacitOutputCount(0x2B, reclaim)).toBe(0)
  })

  test('Ethereum outbox message has exact length and upstream 1024-byte ceiling', () => {
    const message = new Uint8Array(124)
    message[0] = 0x69
    message[85] = 1
    message[86] = 2
    message[119] = 3
    expect(decodeEthCall(message)?.destinationChain).toBe(0x0102)
    expect(decodeEthCall(message)?.payload.length).toBe(3)
    expect(decodeEthCall(message.slice(0, 123))).toBeNull()
    expect(decodeEthCall(new Uint8Array([...message, 0]))).toBeNull()
    const tooLong = new Uint8Array(121 + 1025)
    tooLong[0] = 0x69
    new DataView(tooLong.buffer).setUint16(119, 1025, true)
    expect(decodeEthCall(tooLong)).toBeNull()
  })
})

describe('sidecar validation outcomes & carrier selection', () => {
  const verified = (check: VerifiedCheck['check']): VerifiedCheck => ({
    check, verdict: 'verified', provenance: { implementation: 'independent-consensus', reference: `trace:${check}` },
  })

  test('capture and decode do not accept; missing independent checks stay pending', () => {
    expect(captured().status).toBe('captured')
    expect(decoded().status).toBe('decoded')
    expect(assessExternal(['ancestry', 'ordered-state'], [verified('ancestry')])).toMatchObject({
      status: 'pending-external', inputs: 'not-assessed', missing: ['ordered-state'],
    })
    expect(assessExternal([], [])).toMatchObject({ status: 'pending-external' })
    expect(assessExternal(['ancestry'], [{ ...verified('ancestry'), provenance: { implementation: '', reference: 'x' } }]).status).toBe('pending-external')
  })

  test('reserved and unknown receive no credit; invalid reports do not assert consumption', () => {
    for (const classification of ['reserved', 'unknown'] as const) {
      expect(assessExternal(['ancestry'], [verified('ancestry')], classification)).toMatchObject({
        status: 'archivally-unsupported', reason: classification, inputs: 'not-assessed',
      })
    }
    expect(assessExternal(['ancestry'], [{ ...verified('ancestry'), verdict: 'invalid' }])).toMatchObject({
      status: 'reported-invalid', inputs: 'not-assessed',
    })
  })

  test('even complete spoofed reports never grant acceptance or credit', () => {
    expect(assessExternal(['ancestry', 'ordered-state', 'pool-reflection'], [
      verified('ancestry'), verified('ordered-state'), verified('pool-reflection'),
    ])).toMatchObject({ status: 'externally-reported', inputs: 'not-assessed' })
    const spoofed = assessExternal(['ancestry'], [{
      check: 'ancestry', verdict: 'verified',
      provenance: { implementation: 'pretend-consensus', reference: 'fabricated-proof' },
    }])
    expect(spoofed).toMatchObject({ status: 'externally-reported', inputs: 'not-assessed' })
  })

  const entry = (vin: number, opcodeByte: number, canonicalFrame = true): CarrierRecord =>
    ({ vin, opcodeByte, payload: Uint8Array.of(opcodeByte), canonicalFrame })

  test('shield at input zero suppresses all later pool candidates while leaving archive records', () => {
    const selected = selectPoolCarrierRecords([entry(3, 0x6E), entry(1, 0x6D), entry(0, 0x6C)])
    expect(selected.map(item => item.disposition)).toEqual([
      'candidate-shield', 'suppressed-by-shield', 'suppressed-by-shield',
    ])
  })

  test('spends can ride any input; aggregates need nonzero input; later shields cannot activate', () => {
    const selected = selectPoolCarrierRecords([
      entry(4, 0x6E), entry(1, 0x6C), entry(3, 0x6D),
      entry(0, 0x6E), entry(2, 0x6D), entry(5, 0x49),
    ])
    expect(selected.map(item => item.disposition)).toEqual([
      'invalid-position', 'invalid-position', 'candidate-spend',
      'candidate-spend', 'candidate-aggregate', 'not-pool',
    ])
    expect(selectPoolCarrierRecords([entry(0, 0x6C, false), entry(1, 0x6D)])
      .map(item => item.disposition)).toEqual(['noncanonical', 'candidate-spend'])
  })
})

describe('opcode descriptors & combined opcode views', () => {
  test('opcodeFamily and describeOpcode cover every protocol family and reject invalid bytes', () => {
    const cases: readonly [number, ReturnType<typeof opcodeFamily>, boolean][] = [
      [0x21, 'issuance', true],
      [0x23, 'transfer', true],
      [0x26, 'trade', true],
      [0x2d, 'amm', true],
      [0x36, 'farm', true],
      [0x65, 'bridge', true],
      [0x6d, 'btc-pool', true],
      [0x29, 'legacy', true],
      [0x49, 'reserved', false],
      [0xfd, 'unknown', false],
    ]
    for (const [byte, family, active] of cases) {
      expect(opcodeFamily(byte)).toBe(family)
      const desc = describeOpcode(byte)
      expect(desc.byte).toBe(byte)
      expect(desc.hex).toBe(`0x${byte.toString(16).padStart(2, '0')}`)
      expect(desc.family).toBe(family)
      expect(desc.active).toBe(active)
    }
    for (const bad of [-1, 256, 1.5, NaN]) {
      expect(() => opcodeFamily(bad)).toThrow(RangeError)
      expect(() => describeOpcode(bad)).toThrow(RangeError)
    }
  })

  test('inspectOpcodePayload provides structured views for valid, reserved, unknown, and empty payloads', () => {
    expect(inspectOpcodePayload(new Uint8Array(0))).toBeNull()

    const cetch = new Uint8Array(81)
    cetch.set([0x21, 1, 0x41, 8])
    const revealTxid = 'ab'.repeat(32)
    const cetchView = inspectOpcodePayload(cetch, { txid: revealTxid, vout: 0 })!
    expect(cetchView.descriptor.family).toBe('issuance')
    expect(cetchView.descriptor.name).toBe('T_CETCH')
    expect(cetchView.acceptance.state).toBe('pending')
    expect(cetchView.operation?.kind).toBe('etch')
    expect(cetchView.outputs).toEqual([{ vout: 0, role: 'asset-note' }])
    expect(cetchView.assetOutputs).toHaveLength(1)
    expect(cetchView.assetAssociation.candidate).toEqual(deriveAssetId(revealTxid, 0))
    expect(cetchView.leadingAssetOutputs).toBe(1)

    const cxfer = new Uint8Array(98 + 41 + 2)
    cxfer[0] = 0x23
    cxfer.fill(0xcd, 1, 33)
    cxfer[97] = 1
    const cxferView = inspectOpcodePayload(cxfer)!
    expect(cxferView.descriptor.family).toBe('transfer')
    expect(cxferView.operation?.kind).toBe('transfer')
    expect(cxferView.assetAssociation.candidate).toEqual(new Uint8Array(32).fill(0xcd))
    expect(cxferView.leadingAssetOutputs).toBe(1)

    const reservedView = inspectOpcodePayload(new Uint8Array([0x49, 1, 2]))!
    expect(reservedView.descriptor.family).toBe('reserved')
    expect(reservedView.acceptance.state).toBe('unsupported')
    expect(reservedView.operation).toBeNull()
    expect(reservedView.outputs).toEqual([])

    const unknownView = inspectOpcodePayload(new Uint8Array([0xfd, 9]))!
    expect(unknownView.descriptor.family).toBe('unknown')
    expect(unknownView.descriptor.name).toBeNull()
    expect(unknownView.acceptance.state).toBe('unsupported')
    expect(unknownView.operation).toBeNull()
  })
})
