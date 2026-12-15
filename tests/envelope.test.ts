import { describe, expect, test } from 'bun:test'
import { decodePayload, witnessHasTacitMagicHex } from '../src/validator/envelope.ts'
import { discoverCarrierEnvelopes } from '../src/validator/envelope.ts'
import { carrierRecords } from '../src/validator/envelope.ts'
import { ScriptReader } from '../src/validator/envelope.ts'
import { decodeTacitFrame } from '../src/validator/envelope.ts'
import { TacitEnvelopeScanner } from '../src/validator/envelope.ts'
import { OPCODES_INFO } from '../src/validator/wire.ts'
import { parseCanonicalEnvelope, canonicalEnvelopeAtInput, canonicalRevealAtInput, canonicalRevealFromScript } from '../src/validator/envelope.ts'
import type { BitcoinTx } from '../src/common/index.ts'

function envelopeScript(opcodeHex: string): string {
  const pubkey = '11'.repeat(32)
  return `20${pubkey}ac00630554414349544c010101${opcodeHex}68`
}

function makeTx(witnessHex: string): BitcoinTx {
  return { vin: [{ txinwitness: ['00', witnessHex] }] } as unknown as BitcoinTx
}

describe('Tacit envelope framing & opcode registry', () => {
  const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'))

  test('decodePayload rejects unknown opcode with 2-digit hex', () => {
    const dp = decodePayload(new Uint8Array([0x03]))
    expect(dp.ok).toBe(false)
    if (!dp.ok) expect(dp.error).toBe('unknown opcode 0x03')
  })

  test('accepts all known TACIT opcodes through the scanner and registry', () => {
    const scanner = new TacitEnvelopeScanner()
    for (const info of Object.values(OPCODES_INFO)) {
      const hex = info.value.toString(16).padStart(2, '0')
      const dp = decodePayload(Uint8Array.from([info.value]))
      expect(dp.ok).toBe(true)
      if (dp.ok) expect(dp.opcode).toBe(info.name)
      const observations = scanner.scan(makeTx(envelopeScript(hex))).observations
      expect(observations).toHaveLength(1)
      expect(observations[0]!.opcodeName).toBe(info.name)
      expect(observations[0]!.payload[0]).toBe(info.value)
    }
  })

  test('decodeTacitFrame rejects bad magic, version, frame, and oversized PUSHDATA4', () => {
    const badMagic = '20' + '11'.repeat(32) + 'ac006305464f4f4f4c0101012168'
    const magic = decodeTacitFrame(bytes(badMagic))
    expect(magic.ok).toBe(false)
    if (!magic.ok) expect(magic.error).toContain('magic')

    const badVersion = '20' + '11'.repeat(32) + 'ac00630554414349544c0102' + '0121' + '68'
    const version = decodeTacitFrame(bytes(badVersion))
    expect(version.ok).toBe(false)
    if (!version.ok) expect(version.error).toContain('version')

    const noFrame = '20' + '11'.repeat(32) + 'ac'
    const frame = decodeTacitFrame(bytes(noFrame))
    expect(frame.ok).toBe(false)
    if (!frame.ok) expect(frame.error).toContain('envelope frame')

    const bigPush4 = '20' + '11'.repeat(32) + 'ac00634effffffff0554414349544c0101012168'
    const push4 = decodeTacitFrame(bytes(bigPush4))
    expect(push4.ok).toBe(false)
    if (!push4.ok) expect(push4.error).toBe('truncated PUSHDATA4 data')
  })

  test('does not discover a later TACIT frame after an unrelated OP_FALSE OP_IF', () => {
    const script = '20' + '11'.repeat(32) + 'ac' + '006301aa68' + '00630554414349544c0101012168'
    expect(decodeTacitFrame(bytes(script)).ok).toBe(false)
    expect(parseCanonicalEnvelope(bytes(script))).toBeNull()
  })

  test('scanner reports unknown opcode while raw framing remains readable', () => {
    const unknownTx = makeTx(envelopeScript('ff'))
    const frame = decodeTacitFrame(bytes(envelopeScript('ff')))
    expect(frame.ok).toBe(true)
    if (frame.ok) expect(frame.payload[0]).toBe(0xff)

    const observation = new TacitEnvelopeScanner().scan(unknownTx).observations[0]!
    expect(observation.opcodeName).toBeNull()
    expect(observation.status).toBe('unknown-opcode')
  })

  test('decodeTacitFrame returns payload bytes and witnessHasTacitMagicHex scans hex', () => {
    const frame = decodeTacitFrame(bytes(envelopeScript('21')))
    expect(frame.ok).toBe(true)
    if (frame.ok) expect(frame.payload[0]).toBe(0x21)

    expect(witnessHasTacitMagicHex('5441434954')).toBe(true)
    expect(witnessHasTacitMagicHex('deadbeef')).toBe(false)
    expect(witnessHasTacitMagicHex('')).toBe(false)
    expect(witnessHasTacitMagicHex('00'.repeat(100) + '5441434954' + 'ff'.repeat(100))).toBe(true)
  })
})

describe('envelope scanner & script reader', () => {
  const magic = '0554414349540101'
  const script = (payload: string, body = ''): string =>
    `20${'22'.repeat(32)}ac0063${magic}${body}${(payload.length / 2).toString(16).padStart(2, '0')}${payload}68`
  const witness = (payload: string, body = ''): string[] =>
    ['11'.repeat(64), script(payload, body), `c0${'33'.repeat(32)}`]
  const tx = (...inputs: string[][]): BitcoinTx => ({
    txid: 'aa'.repeat(32),
    vin: inputs.map(txinwitness => ({ txid: 'bb'.repeat(32), vout: 0, txinwitness })),
    vout: [],
  })

  test('ScriptReader rejects oversized PUSHDATA4 instead of a negative length', () => {
    const reader = new ScriptReader(Uint8Array.from(Buffer.from('4effffffff', 'hex')))
    expect(() => reader.read()).toThrow('truncated PUSHDATA4 data')
  })

  test('archival framing tolerates OP_0 in the body while canonical framing does not', () => {
    const framed = decodeTacitFrame(Uint8Array.from(Buffer.from(script('29', '00'), 'hex')))
    expect(framed.ok).toBe(true)
    if (framed.ok) expect(framed.payload[0]).toBe(0x29)
    expect(parseCanonicalEnvelope(Uint8Array.from(Buffer.from(script('29', '00'), 'hex')))).toBeNull()
  })

  test('scanner reports canonical, unknown, reserved, and noncanonical carriers without suppressing later inputs', () => {
    const scan = new TacitEnvelopeScanner().scan(tx(witness('29'), witness('ff'), witness('30')))
    expect(scan.observations.map(item => [item.vin, item.status])).toEqual([
      [0, 'canonical'], [1, 'unknown-opcode'], [2, 'reserved'],
    ])
    expect(scan.diagnostics.map(item => [item.vin, item.reason])).toEqual([
      [1, 'unknown-opcode'], [2, 'reserved-opcode'],
    ])

    const noncanUnknown = new TacitEnvelopeScanner().scan(tx(['00', script('ff')]))
    expect(noncanUnknown.diagnostics.map(d => d.reason)).toEqual(['noncanonical-reveal', 'unknown-opcode'])
    expect(noncanUnknown.observations).toHaveLength(1)

    const malformed = witness('29')
    malformed[1] = malformed[1].slice(0, -2)
    const afterBad = new TacitEnvelopeScanner().scan(tx(malformed, witness('29')))
    expect(afterBad.observations.map(item => item.vin)).toEqual([1])
    expect(afterBad.diagnostics.map(item => [item.vin, item.reason])).toEqual([[0, 'malformed-frame']])

    const noncan = new TacitEnvelopeScanner().scan(tx(['00', script('29')]))
    expect(noncan.observations).toHaveLength(1)
    expect(noncan.observations[0].canonicalReveal).toBe(false)
    expect(noncan.diagnostics[0].reason).toBe('noncanonical-reveal')
  })

  test('index-all policy: valid OP_FALSE OP_IF TACIT start in any witness item is kept; bare ASCII magic is ignored', () => {
    const malformedLeaf = witness('29')
    malformedLeaf[1] = malformedLeaf[1].slice(0, -2)
    const scan = new TacitEnvelopeScanner().scan(tx(
      ['0063055441434954aa'],           // valid OP_FALSE OP_IF TACIT start, broken body
      malformedLeaf,                    // truncated canonical-shape leaf
      ['00', '11', script('29')],       // framed leaf at a non-canonical item index
      ['5441434954aa'],                 // bare ASCII "TACIT" with NO OP_FALSE OP_IF start -> ignored
      ['00', '51'],                     // ordinary input, not a carrier
    ))
    expect(scan.malformed.map(m => [m.vin, m.item])).toEqual([[0, 0], [1, 1]])
    expect(scan.observations.map(o => [o.vin, o.item, o.canonicalReveal])).toEqual([[2, 2, false]])
    expect(new TacitEnvelopeScanner().scan(tx(['00', '51'])).malformed).toEqual([])
    // Odd-nibble hex match ('0' + '5441434954' + '0') is NOT real byte-aligned TACIT envelope
    const oddNibble = new TacitEnvelopeScanner().scan(tx(['054414349540']))
    expect(oddNibble.observations).toEqual([])
    expect(oddNibble.malformed).toEqual([])
  })
})

describe('canonical Tacit leaf script', () => {
  const key = new Uint8Array(32).fill(7)
  const prefix = [32, ...key, 0xac, 0x00, 0x63]
  const magic = [5, 0x54, 0x41, 0x43, 0x49, 0x54]
  const version = [1, 1]
  const frame = (...body: number[]): Uint8Array =>
    Uint8Array.from([...prefix, ...magic, ...version, ...body, 0x68])

  test('upstream signer/checksig and envelope with payload split at 520 bytes', () => {
    const chunk = new Array(520).fill(0x42)
    chunk[0] = 0xff
    const result = parseCanonicalEnvelope(frame(0x4d, 8, 2, ...chunk, 1, 0x99))
    expect(result?.signingPubXonly).toEqual(key)
    expect(result?.opcode).toBe(0xff)
    expect(result?.payload).toEqual(Uint8Array.from([...chunk, 0x99]))
  })

  test('accepts canonical direct, PUSHDATA1 and PUSHDATA2 boundaries', () => {
    for (const n of [75, 76, 255, 256, 520]) {
      const push = n <= 75 ? [n] : n <= 255 ? [0x4c, n] : [0x4d, n & 255, n >> 8]
      expect(parseCanonicalEnvelope(frame(...push, ...new Array(n).fill(3)))?.payload.length).toBe(n)
    }
  })

  test('rejects malformed and noncanonical framing', () => {
    const valid = frame(1, 0xff)
    const variants = [
      Uint8Array.from([0x00, ...valid]),
      Uint8Array.from([33, ...valid.slice(1)]),
      Uint8Array.from([...valid.slice(0, 33), 0x75, ...valid.slice(34)]),
      Uint8Array.from([...valid.slice(0, 34), 0x51, ...valid.slice(35)]),
      Uint8Array.from([...valid.slice(0, 35), 0x64, ...valid.slice(36)]),
      frame(0x4e, 1, 0, 0, 0, 0xff),
      frame(0, 1, 0xff),
      frame(1, 0xff, 0),
      Uint8Array.from([...prefix, ...magic, ...version, 0, 1, 0xff, 0x68]),
      frame(0x51, 1, 0xff),
      frame(0x4d, 9, 2, ...new Array(521).fill(1)),
      frame(0x4c),
      frame(0x4d, 1),
      frame(2, 0xff),
      frame(0),
      Uint8Array.from([...valid.slice(0, -1)]),
      Uint8Array.from([...valid, 0x00]),
      Uint8Array.from([...valid.slice(0, -1), 0x68, 0x68]),
      Uint8Array.from([...valid.slice(0, -1), 0x63, 0x68]),
      Uint8Array.from([...prefix, 5, 0x54, 0x41, 0x43, 0x49, 0x55, ...version, 1, 1, 0x68]),
      Uint8Array.from([...prefix, ...magic, 1, 2, 1, 1, 0x68]),
    ]
    for (const script of variants) expect(parseCanonicalEnvelope(script)).toBeNull()
    expect(parseCanonicalEnvelope(frame(0x4c, 1, 0xff))?.opcode).toBe(0xff)
    expect(parseCanonicalEnvelope(frame(0x4d, 1, 0, 0xff))?.opcode).toBe(0xff)
  })

  test('inspects an individual input and checks SPEC §3.1 reveal witness structure', () => {
    const hex = Buffer.from(frame(1, 0xff)).toString('hex')
    const tx = { vin: [{ txinwitness: [] }, { txinwitness: ['00', hex] }] } as BitcoinTx
    expect(canonicalEnvelopeAtInput(tx, 0)).toBeNull()
    expect(canonicalEnvelopeAtInput(tx, 1)?.opcode).toBe(0xff)
    tx.vin[1].txinwitness![1] = 'nothex'
    expect(canonicalEnvelopeAtInput(tx, 1)).toBeNull()

    const witness = ['11'.repeat(64), hex, `c0${'22'.repeat(32)}`]
    const revealTx = { vin: [{ txinwitness: witness }] } as BitcoinTx
    expect(canonicalRevealAtInput(revealTx, 0)?.opcode).toBe(0xff)
    expect(canonicalRevealFromScript(revealTx, 0, frame(1, 0xff))).toEqual(canonicalRevealAtInput(revealTx, 0))
    for (const bad of [
      ['11', hex, witness[2]],
      ['11'.repeat(64), hex],
      [...witness, '50'],
      [witness[0], hex, `c2${'22'.repeat(32)}`],
      [witness[0], hex, 'c0'],
    ]) {
      revealTx.vin[0].txinwitness = bad
      expect(canonicalEnvelopeAtInput(revealTx, 0)).not.toBeNull()
      expect(canonicalRevealAtInput(revealTx, 0)).toBeNull()
      expect(canonicalRevealFromScript(revealTx, 0, frame(1, 0xff))).toBeNull()
    }
  })
})

describe('raw carrier discovery', () => {
  const script = (op: number): string => `0063055441434954010101${op.toString(16).padStart(2, '0')}68`
  const tx = (...witnesses: (string | null)[]): BitcoinTx =>
    ({ vin: witnesses.map(w => ({ txinwitness: w ? ['00', w, '00'] : [] })) }) as BitcoinTx

  test('finds later-input spends, skips malformed frames, and records inputs independently', () => {
    const carrier = tx(script(0x21), null, script(0x6d), script(0x49), script(0xff))
    expect(discoverCarrierEnvelopes(carrier).map(e => [e.vin, e.payload[0]])).toEqual([[0, 0x21], [2, 0x6d], [3, 0x49], [4, 0xff]])
    expect(discoverCarrierEnvelopes(tx(null, 'deadbeef', script(0x6e))).map(e => [e.vin, e.payload[0]])).toEqual([[2, 0x6e]])

    const poolCarrier = tx(script(0x6c), script(0x6d), script(0x6e), script(0x49))
    const records = carrierRecords(poolCarrier)
    expect(records.map(r => [r.vin, r.opcodeByte, r.canonicalFrame])).toEqual([
      [0, 0x6c, false], [1, 0x6d, false], [2, 0x6e, false], [3, 0x49, false],
    ])
    expect(records[1].payload).toEqual(Uint8Array.of(0x6d))
  })
})
