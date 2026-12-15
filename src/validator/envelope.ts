import {
  MAGIC, VERSION,
  OP_0, OP_PUSHDATA1, OP_PUSHDATA2, OP_PUSHDATA4,
  OP_1NEGATE, OP_1, OP_16, OP_IF, OP_NOTIF, OP_ENDIF,
} from '../common/config.ts'
import { OPCODES_INFO, type OpcodeInfo, type OpcodeStatus } from './wire.ts'
import { equals as equalBytes } from 'multiformats/bytes'
import { concatBytes } from '@noble/hashes/utils'
import { hexToBytes } from '../common/codec.ts'
import { hasTacitEnvelopeStart, witnessHasTacitMagicHex } from '../common/codec.ts'
import type { BitcoinTx, DecodePayloadResult } from '../common/types.ts'

// Single source of truth for the magic/envelope-start prefilter lives in common/codec.ts.
export {
  hasTacitEnvelopeStart,
  witnessHasTacitMagicHex,
  txHasTacitEnvelopeStart,
} from '../common/codec.ts'

// ============================================================================
// Bitcoin Script Push Reader
// ============================================================================

/** One parsed Bitcoin script op. Data pushes carry their exact bytes. */
export type ScriptOp =
  | { readonly kind: 'push'; readonly data: Uint8Array }
  | { readonly kind: 'op'; readonly code: number }

/**
 * Minimal, strict Bitcoin script reader. It parses pushdata/op boundaries
 * only; it does not execute scripts or assign protocol meaning.
 */
export class ScriptReader {
  private position = 0

  constructor(private readonly bytes: Uint8Array) {}

  get offset(): number { return this.position }
  get done(): boolean { return this.position >= this.bytes.length }

  readAll(): ScriptOp[] {
    const ops: ScriptOp[] = []
    while (!this.done) ops.push(this.read())
    return ops
  }

  read(): ScriptOp {
    const op = this.take(1, 'opcode')[0]
    if (op === OP_0) return { kind: 'push', data: new Uint8Array(0) }
    if (op >= 0x01 && op <= 0x4b) return { kind: 'push', data: this.take(op, 'push') }
    if (op === OP_PUSHDATA1) {
      const n = this.uint(1, 'PUSHDATA1')
      return { kind: 'push', data: this.take(n, 'PUSHDATA1 data') }
    }
    if (op === OP_PUSHDATA2) {
      const n = this.uint(2, 'PUSHDATA2')
      return { kind: 'push', data: this.take(n, 'PUSHDATA2 data') }
    }
    if (op === OP_PUSHDATA4) {
      const n = this.uint(4, 'PUSHDATA4')
      return { kind: 'push', data: this.take(n, 'PUSHDATA4 data') }
    }
    if (op === OP_1NEGATE) return { kind: 'push', data: new Uint8Array([0x81]) }
    if (op >= OP_1 && op <= OP_16) return { kind: 'push', data: new Uint8Array([op - OP_1 + 1]) }
    return { kind: 'op', code: op }
  }

  private uint(width: number, label: string): number {
    const b = this.take(width, label)
    let value = 0
    for (let i = width - 1; i >= 0; i--) value = value * 256 + b[i]
    return value >>> 0
  }

  private take(length: number, label: string): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || this.position + length > this.bytes.length)
      throw new Error(`truncated ${label}`)
    const slice = this.bytes.slice(this.position, this.position + length)
    this.position += length
    return slice
  }
}

// ============================================================================
// Archival OP_IF Frame Decoder
// ============================================================================

/** Archival frame discovery: first `OP_FALSE OP_IF ... OP_ENDIF` in the script. */
export function findEnvelopePushes(ops: readonly ScriptOp[]): Uint8Array[] | null {
  for (let i = 0; i < ops.length - 1; i++) {
    const a = ops[i]
    const b = ops[i + 1]
    if (a.kind !== 'push' || a.data.length !== 0 || b.kind !== 'op' || b.code !== OP_IF) continue
    const pushes: Uint8Array[] = []
    let depth = 1
    for (let j = i + 2; j < ops.length; j++) {
      const op = ops[j]
      if (op.kind === 'push') { pushes.push(op.data); continue }
      if (op.code === OP_IF || op.code === OP_NOTIF) depth += 1
      else if (op.code === OP_ENDIF && --depth === 0) return pushes
    }
    return null
  }
  return null
}

export type FrameDecode =
  | { readonly ok: true; readonly payload: Uint8Array }
  | { readonly ok: false; readonly error: string }

const magicEquals = (bytes: Uint8Array): boolean =>
  bytes.length === MAGIC.length && equalBytes(bytes, MAGIC)

/**
 * Decode the TACIT magic/version/payload pushes from an envelope script.
 * This validates framing only; it does not recognise or validate an opcode.
 */
export function decodeTacitFrame(script: Uint8Array): FrameDecode {
  try {
    const pushes = findEnvelopePushes(new ScriptReader(script).readAll())
    if (!pushes || pushes.length < 3) return { ok: false, error: 'no envelope frame' }
    if (!magicEquals(pushes[0])) return { ok: false, error: 'bad magic' }
    if (pushes[1].length !== 1 || pushes[1][0] !== VERSION) return { ok: false, error: 'bad version' }
    return { ok: true, payload: concatBytes(...pushes.slice(2)) }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

// ============================================================================
// Canonical SPEC §3.1 Leaf & Three-Item Witness Checks
// ============================================================================

/**
 * Canonical Tacit tapscript leaf framing. Unlike discovery, this requires the
 * complete signer/checksig prefix and consumes the entire script.
 * This does not validate the opcode, payload semantics, signature, or state.
 */
export interface CanonicalEnvelope {
  signingPubXonly: Uint8Array
  opcode: number
  payload: Uint8Array
}

/** Inspect one witness input without treating it as an accepted protocol op. */
export function canonicalEnvelopeAtInput(tx: BitcoinTx, vin: number): CanonicalEnvelope | null {
  const hex = tx.vin?.[vin]?.txinwitness?.[1]
  if (!hex || !/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null
  return parseCanonicalEnvelope(hexToBytes(hex))
}

/**
 * Check the SPEC §3.1 three-item reveal witness shape in addition to leaf framing.
 * This does not authenticate the spent P2TR output, NUMS commitment or signature.
 */
export function canonicalRevealAtInput(tx: BitcoinTx, vin: number): CanonicalEnvelope | null {
  return canonicalRevealFromScript(tx, vin, undefined)
}

/** Internal fast path for a script already decoded from this input's witness. */
export function canonicalRevealFromScript(tx: BitcoinTx, vin: number, script: Uint8Array | undefined): CanonicalEnvelope | null {
  const witness = tx.vin?.[vin]?.txinwitness
  if (!witness || witness.length !== 3) return null
  const [sigHex, , controlHex] = witness
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(sigHex) || ![128, 130].includes(sigHex.length) ||
    !/^(?:[0-9a-fA-F]{2})+$/.test(controlHex) ||
    controlHex.length !== 66 ||
    !['c0', 'c1'].includes(controlHex.slice(0, 2).toLowerCase())) return null
  return script === undefined ? canonicalEnvelopeAtInput(tx, vin) : parseCanonicalEnvelope(script)
}

export function parseCanonicalEnvelope(script: Uint8Array): CanonicalEnvelope | null {
  if (!(script instanceof Uint8Array) || script.length < 36 || script[0] !== 32) return null
  const signingPubXonly = script.slice(1, 33)
  if (script[33] !== 0xac || script[34] !== 0x00 || script[35] !== 0x63) return null

  let position = 36
  const pushes: Uint8Array[] = []
  while (position < script.length && script[position] !== 0x68) {
    const op = script[position++]
    let length: number
    // SPEC §3.1 / upstream worker and dapp: OP_0 inside the body is not
    // an envelope push. OP_FALSE is allowed only in the leaf prefix.
    if (op >= 1 && op <= 75) length = op
    else if (op === 0x4c) {
      if (position >= script.length) return null
      length = script[position++]
    } else if (op === 0x4d) {
      if (position + 2 > script.length) return null
      length = script[position] | (script[position + 1] << 8)
      position += 2
    } else return null

    if (length > 520 || position + length > script.length) return null
    pushes.push(script.slice(position, position + length))
    position += length
  }
  if (position !== script.length - 1 || script[position] !== 0x68 || pushes.length < 3) return null
  const payload = concatBytes(...pushes.slice(2))
  if (!equalBytes(pushes[0], MAGIC) || pushes[1].length !== 1 || pushes[1][0] !== VERSION ||
      payload.length === 0) return null
  return { signingPubXonly, opcode: payload[0], payload }
}

// ============================================================================
// Opcode Registry & Per-Input Scanner
// ============================================================================

/**
 * Byte-registry view of known opcodes. This is a label lookup, not an
 * activation or validity oracle.
 */
export class OpcodeRegistry {
  private readonly byValue = new Map<number, OpcodeInfo>()

  constructor(entries: Record<string, OpcodeInfo> = OPCODES_INFO) {
    for (const info of Object.values(entries)) {
      if (this.byValue.has(info.value)) throw new Error(`Duplicate opcode byte 0x${info.value.toString(16)}`)
      this.byValue.set(info.value, info)
    }
  }

  info(code: number): OpcodeInfo | undefined {
    return this.byValue.get(code)
  }

  name(code: number): string | undefined {
    return this.byValue.get(code)?.name
  }

  status(code: number): OpcodeStatus | undefined {
    return this.byValue.get(code)?.status
  }

  /** Registered and currently not reserved. Still not a validity claim. */
  isActive(code: number): boolean {
    const status = this.status(code)
    return status === 'shipped' || status === 'drafted'
  }
}

export type EnvelopeStatus =
  | 'canonical'
  | 'noncanonical'
  | 'unknown-opcode'
  | 'reserved'

export interface EnvelopeObservation {
  readonly vin: number
  /** Witness stack item index that carried the frame (canonical reveals use 1). */
  readonly item: number
  readonly payload: Uint8Array
  readonly opcodeByte: number
  readonly opcodeName: string | null
  readonly canonicalReveal: boolean
  readonly status: EnvelopeStatus
}

export interface EnvelopeDiagnostic {
  readonly vin: number
  readonly reason: 'malformed-frame' | 'noncanonical-reveal' | 'unknown-opcode' | 'reserved-opcode'
  readonly detail: string
  readonly witnessHex: string
}

/** A witness item containing raw TACIT magic that does not decode as a frame. Still indexed. */
export interface MalformedCarrier {
  readonly vin: number
  readonly item: number
  readonly detail: string
}

export interface EnvelopeScan {
  readonly observations: EnvelopeObservation[]
  /** Magic-bearing items that fail framing; indexed verbatim so future/unknown layouts are never lost. */
  readonly malformed: MalformedCarrier[]
  readonly diagnostics: EnvelopeDiagnostic[]
}

/** Index policy: a tx is indexed iff any input witness item carries an OP_FALSE OP_IF "TACIT" envelope start. */
export const isIndexable = (scan: EnvelopeScan): boolean =>
  scan.observations.length > 0 || scan.malformed.length > 0

/**
 * Stateless envelope observation over a Bitcoin transaction. Checks every
 * witness item of every input for TACIT magic: decodable frames become
 * observations, undecodable ones become `malformed` carriers. Nothing with
 * magic is dropped; no UTXO, proof, policy or ordered-state validation.
 */
export class TacitEnvelopeScanner {
  constructor(private readonly registry: OpcodeRegistry = new OpcodeRegistry()) {}

  /** Scan every input in order. Deterministic and side-effect free. */
  scan(tx: BitcoinTx): EnvelopeScan {
    const observations: EnvelopeObservation[] = []
    const malformed: MalformedCarrier[] = []
    const diagnostics: EnvelopeDiagnostic[] = []
    for (let vin = 0; vin < (tx.vin?.length ?? 0); vin++) {
      const witness = tx.vin[vin]?.txinwitness ?? []
      for (let item = 0; item < witness.length; item++) {
        const witnessHex = witness[item]
        if (typeof witnessHex !== 'string' || !witnessHasTacitMagicHex(witnessHex)) continue
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(witnessHex)) throw new Error(`Invalid witness hex at vin ${vin} item ${item}`)
        const script = hexToBytes(witnessHex)
        if (!hasTacitEnvelopeStart(script)) continue
        const frame = decodeTacitFrame(script)
        if (!frame.ok || frame.payload.length === 0) {
          const detail = frame.ok ? 'empty payload' : frame.error
          malformed.push({ vin, item, detail })
          diagnostics.push({ vin, reason: 'malformed-frame', detail, witnessHex })
          continue
        }
        const opcodeByte = frame.payload[0]
        const opcodeName = this.registry.name(opcodeByte) ?? null
        const canonicalReveal = item === 1 && canonicalRevealFromScript(tx, vin, script) !== null
        const status = this.classify(opcodeByte, canonicalReveal)
        observations.push({ vin, item, payload: frame.payload, opcodeByte, opcodeName, canonicalReveal, status })
        if (!canonicalReveal) diagnostics.push(this.diagnosticFor('noncanonical', opcodeByte, opcodeName, vin, witnessHex))
        if (status === 'unknown-opcode' || status === 'reserved')
          diagnostics.push(this.diagnosticFor(status, opcodeByte, opcodeName, vin, witnessHex))
      }
    }
    return { observations, malformed, diagnostics }
  }

  private classify(opcodeByte: number, canonicalReveal: boolean): EnvelopeStatus {
    if (!this.registry.name(opcodeByte)) return 'unknown-opcode'
    if (this.registry.status(opcodeByte) === 'reserved') return 'reserved'
    return canonicalReveal ? 'canonical' : 'noncanonical'
  }

  private diagnosticFor(
    status: Exclude<EnvelopeStatus, 'canonical'>, opcodeByte: number,
    opcodeName: string | null, vin: number, witnessHex: string,
  ): EnvelopeDiagnostic {
    switch (status) {
      case 'unknown-opcode':
        return { vin, reason: 'unknown-opcode', witnessHex,
          detail: `unknown opcode 0x${opcodeByte.toString(16).padStart(2, '0')}` }
      case 'reserved':
        return { vin, reason: 'reserved-opcode', witnessHex,
          detail: `reserved opcode ${opcodeName ?? opcodeByte}` }
      case 'noncanonical':
        return { vin, reason: 'noncanonical-reveal', witnessHex,
          detail: 'framed carrier is not a canonical three-item reveal' }
    }
  }
}

// ============================================================================
// Convenience Discovery & Input-Zero Helpers
// ============================================================================

/** Raw, structurally decoded carrier envelope; no opcode or consensus validation. */
export interface CarrierEnvelope {
  vin: number
  payload: Uint8Array
}

const defaultRegistry = new OpcodeRegistry()
const defaultScanner = new TacitEnvelopeScanner(defaultRegistry)

/** Discover envelope payloads in Bitcoin input order, including unknown and reserved opcodes. */
export function discoverCarrierEnvelopes(tx: BitcoinTx): CarrierEnvelope[] {
  return defaultScanner.scan(tx).observations.map(({ vin, payload }) => ({ vin, payload }))
}

/** Recognise a registered opcode byte; does not validate payload or state. */
export function decodePayload(payload: Uint8Array): DecodePayloadResult {
  if (payload.length < 1) return { ok: false, error: 'empty payload' }
  const op = payload[0]
  const name = defaultRegistry.name(op)
  if (!name) return { ok: false, error: `unknown opcode 0x${op.toString(16).padStart(2, '0')}` }
  return { ok: true, opcode: name }
}

/** Convenience projection of framed carriers for pool-selection helpers. */
export function carrierRecords(tx: BitcoinTx):
  { vin: number; payload: Uint8Array; opcodeByte: number; canonicalFrame: boolean }[] {
  return defaultScanner.scan(tx).observations
    .filter(item => item.payload.length > 0)
    .map(item => ({
      vin: item.vin,
      payload: item.payload,
      opcodeByte: item.opcodeByte,
      canonicalFrame: item.item === 1 && canonicalEnvelopeAtInput(tx, item.vin) !== null,
    }))
}
