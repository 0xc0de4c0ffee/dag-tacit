import { sha256 } from '@noble/hashes/sha2'
import { equals as equalBytes } from 'multiformats/bytes'
import {
  describeOpcode,
  opcodeInfo,
  decodeMint,
  decodePmint,
  decodeBurn,
  decodeTransfer,
  decodeBoundTransfer,
  decodeAtomicTransfer,
  decodeAtomicVariableTransfer,
  decodePreauthBid,
  decodeCetch,
  deriveAssetId,
  decodeTacitOperation,
  assetOutputWire,
  outputCandidates,
  tacitOutputCount,
  candidateAssetAssociation,
  type OpcodeDescriptor,
  type PoolSpend,
  type TacitOperation,
  type AssetOutputWire,
  type OutputCandidate,
  type AssetAssociation,
} from './wire.ts'
import type { BitcoinTx } from '../common/types.ts'
import { bytesToHex } from '../common/codec.ts'
import { canonicalRevealAtInput } from './envelope.ts'

// ============================================================================
// Opcode Acceptance & Governance Closure Policy
// ============================================================================

export type ArchivalOpcodeClass = 'unknown/free' | 'reserved' | 'assigned-but-unchecked'
export type StateReadiness = 'unsupported' | 'pending' | 'checked-by-external-consensus'

export interface OpcodeAcceptance {
  byte: number
  archival: ArchivalOpcodeClass
  name?: string
  state: StateReadiness
}

/** Classify an archival opcode byte without claiming consensus validity. */
export function classifyOpcodeAcceptance(
  byte: number,
  externalConsensusChecked = false,
): OpcodeAcceptance {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError('opcode must be a byte')
  }
  const info = opcodeInfo(byte)
  if (!info || info.status === 'free') {
    return { byte, archival: 'unknown/free', state: 'unsupported' }
  }
  if (info.status === 'reserved') {
    return { byte, archival: 'reserved', name: info.name, state: 'unsupported' }
  }
  return {
    byte,
    archival: 'assigned-but-unchecked',
    name: info.name,
    state: externalConsensusChecked ? 'checked-by-external-consensus' : 'pending',
  }
}

interface Bn254Closure {
  h1: number
  h2: number
  e1: number
  crossOutClaimIds: ReadonlySet<string>
}

type PolicyDecision =
  | { status: 'not-active' }
  | { status: 'blocked'; reason: 'new-value' | 'closed' | 'unlisted-cross-out' }
  | { status: 'pending'; reason: 'cross-out-claim-id' }
  | { status: 'not-blocked-by-closure' }

const NEW_VALUE = new Set([0x29, 0x2d, 0x6c])
const AFFECTED = new Set([0x29, 0x2a, 0x2d, 0x2e, 0x2f, 0x60, 0x62, 0x63, 0x64, 0x65, 0x6c, 0x6d, 0x6e])

/** Optional policy for interpreting already archived Bitcoin envelopes under BN254 closure. */
export function bn254ClosureDecision(
  height: number,
  opcode: number,
  rule: Bn254Closure,
  crossOutClaimId?: string,
): PolicyDecision {
  if (![height, rule.h1, rule.h2, rule.e1].every(Number.isSafeInteger) ||
      height < 0 || rule.h1 < 0 || rule.e1 < 0 || rule.h2 !== rule.h1 + 1008)
    throw new RangeError('BN254 closure requires published H1, H2 = H1 + 1008, and E1')
  if (height < rule.h1) return { status: 'not-active' }
  if (!AFFECTED.has(opcode)) return { status: 'not-blocked-by-closure' }
  if (height >= rule.h2) return { status: 'blocked', reason: 'closed' }
  if (NEW_VALUE.has(opcode)) return { status: 'blocked', reason: 'new-value' }
  if (opcode === 0x65) {
    if (!crossOutClaimId || !/^[0-9a-fA-F]{64}$/.test(crossOutClaimId))
      return { status: 'pending', reason: 'cross-out-claim-id' }
    return rule.crossOutClaimIds.has(crossOutClaimId.toLowerCase())
      ? { status: 'not-blocked-by-closure' }
      : { status: 'blocked', reason: 'unlisted-cross-out' }
  }
  return { status: 'not-blocked-by-closure' }
}

// ============================================================================
// Transparent Candidate Note Graph & Sidecar Outcomes
// ============================================================================

export interface NoteOutpoint { txid: string; vout: number }
export interface CandidateNote extends NoteOutpoint {
  assetId: string
  commitment: string
  spentBy: { txid: string; vin: number }[]
}
export interface NoteLinkIssue {
  txid: string
  vin?: number
  status: 'pending' | 'contradiction'
  reason: string
}
export interface CandidateNoteHistory {
  notes: CandidateNote[]
  issues: NoteLinkIssue[]
}

interface DecodedNoteOperation {
  assetId: string
  assetInputs: number[]
}

function noteOperation(tx: BitcoinTx, payload: Uint8Array): DecodedNoteOperation | null {
  const op = payload[0]
  if (op === 0x21) return decodeCetch(payload) ? { assetId: bytesToHex(deriveAssetId(tx.txid, 0)), assetInputs: [] } : null
  if (op === 0x24) {
    const mint = decodeMint(payload)
    if (!mint || bytesToHex(mint.assetId) !== bytesToHex(deriveAssetId(bytesToHex(mint.etchTxid), 0))) return null
    return { assetId: bytesToHex(mint.assetId), assetInputs: [] }
  }
  if (op === 0x28) {
    const mint = decodePmint(payload)
    if (!mint || bytesToHex(mint.assetId) !== bytesToHex(deriveAssetId(bytesToHex(mint.etchTxid), 0))) return null
    return { assetId: bytesToHex(mint.assetId), assetInputs: [] }
  }
  let asset: Uint8Array | null = null
  let count = 0
  if (op === 0x22 || op === 0x23) {
    asset = decodeTransfer(payload)?.assetId ?? null
    count = tx.vin.length - 1
  } else if (op === 0x39) {
    asset = decodeBoundTransfer(payload)?.assetId ?? null
    count = tx.vin.length - 1
  } else if (op === 0x25) {
    asset = decodeBurn(payload)?.assetId ?? null
    count = tx.vin.length - 1
  } else if (op === 0x26 || op === 0x3c || op === 0x37 || op === 0x3d) {
    const trade = op === 0x37 || op === 0x3d
      ? decodeAtomicVariableTransfer(payload) : decodeAtomicTransfer(payload)
    asset = trade?.assetId ?? null
    count = trade?.assetInputCount ?? 0
  } else if (op === 0x5b || op === 0x5c) {
    const bid = decodePreauthBid(payload)
    asset = bid?.assetId ?? null
    count = bid?.assetInputCount ?? 0
  } else return null
  if (!asset || count < 1 || count >= tx.vin.length) return null
  return { assetId: bytesToHex(asset), assetInputs: Array.from({ length: count }, (_, i) => i + 1) }
}

/** Build candidate spend graph over Bitcoin-ordered transactions; never grants acceptance or credit. */
export function linkTransparentNoteCandidates(transactions: readonly BitcoinTx[]): CandidateNoteHistory {
  const notes = new Map<string, CandidateNote>()
  const issues: NoteLinkIssue[] = []
  for (const tx of transactions) {
    if (!/^[0-9a-fA-F]{64}$/.test(tx.txid)) {
      issues.push({ txid: tx.txid, status: 'pending', reason: 'Missing canonical transaction ID' })
      continue
    }
    for (const [vin, input] of tx.vin.entries()) {
      if (!input.txid || !Number.isSafeInteger(input.vout)) continue
      const spent = notes.get(`${input.txid.toLowerCase()}:${input.vout}`)
      if (spent) spent.spentBy.push({ txid: tx.txid.toLowerCase(), vin })
    }
    const envelope = canonicalRevealAtInput(tx, 0)
    if (!envelope) continue
    const operation = noteOperation(tx, envelope.payload)
    if (!operation) {
      issues.push({ txid: tx.txid, status: 'pending', reason: 'Unsupported or malformed transparent note layout' })
      continue
    }
    let contradicted = false
    for (const vin of operation.assetInputs) {
      const input = tx.vin[vin]
      if (!input?.txid || !Number.isSafeInteger(input.vout) || input.vout! < 0) {
        issues.push({ txid: tx.txid, vin, status: 'pending', reason: 'Missing asset input outpoint' })
        continue
      }
      const parent = notes.get(`${input.txid.toLowerCase()}:${input.vout}`)
      if (!parent) {
        issues.push({ txid: tx.txid, vin, status: 'pending', reason: `Asset input ${input.txid}:${input.vout} is not in the supplied history` })
      } else if (parent.assetId !== operation.assetId) {
        contradicted = true
        issues.push({ txid: tx.txid, vin, status: 'contradiction', reason: `Asset input ${input.txid}:${input.vout} belongs to another asset` })
      }
    }
    if (!contradicted) {
      const outputs = assetOutputWire(envelope.payload)
      if (outputs) for (const output of outputs) {
        if (output.vout >= tx.vout.length) {
          issues.push({ txid: tx.txid, status: 'contradiction', reason: `Missing candidate output vout ${output.vout}` })
          continue
        }
        const note: CandidateNote = {
          txid: tx.txid.toLowerCase(), vout: output.vout,
          assetId: operation.assetId, commitment: bytesToHex(output.commitment), spentBy: [],
        }
        notes.set(`${note.txid}:${note.vout}`, note)
      }
    }
  }
  return { notes: [...notes.values()], issues }
}

export type InputDisposition = 'not-assessed'
export type CheckName = 'ancestry' | 'ordered-state' | 'pool-reflection'

export interface EvidenceProvenance {
  implementation: string
  reference: string
}

export interface VerifiedCheck {
  check: CheckName
  verdict: 'verified' | 'invalid'
  provenance: EvidenceProvenance
}

export type ValidationOutcome =
  | { status: 'captured' | 'decoded'; inputs: 'not-assessed'; evidence: readonly [] }
  | { status: 'pending-external'; inputs: 'not-assessed'; evidence: readonly VerifiedCheck[]; missing: readonly CheckName[] }
  | { status: 'reported-invalid'; inputs: 'not-assessed'; evidence: readonly VerifiedCheck[] }
  | { status: 'archivally-unsupported'; reason: 'reserved' | 'unknown'; inputs: 'not-assessed'; evidence: readonly [] }
  | { status: 'externally-reported'; inputs: 'not-assessed'; evidence: readonly VerifiedCheck[] }

export function captured(): ValidationOutcome {
  return { status: 'captured', inputs: 'not-assessed', evidence: [] }
}

export function decoded(): ValidationOutcome {
  return { status: 'decoded', inputs: 'not-assessed', evidence: [] }
}

export function assessExternal(
  required: readonly CheckName[],
  evidence: readonly VerifiedCheck[],
  classification: 'assigned' | 'reserved' | 'unknown' = 'assigned',
): ValidationOutcome {
  if (classification !== 'assigned') {
    return { status: 'archivally-unsupported', reason: classification, inputs: 'not-assessed', evidence: [] }
  }
  const valid = evidence.filter(item =>
    item.provenance?.implementation?.trim() && item.provenance.reference?.trim()
    && (item.verdict === 'verified' || item.verdict === 'invalid')
    && required.includes(item.check),
  )
  if (valid.some(item => item.verdict === 'invalid')) {
    return { status: 'reported-invalid', inputs: 'not-assessed', evidence: valid }
  }
  const missing = required.filter(check => !valid.some(item => item.check === check && item.verdict === 'verified'))
  if (required.length === 0 || missing.length > 0) {
    return { status: 'pending-external', inputs: 'not-assessed', evidence: valid, missing }
  }
  return { status: 'externally-reported', inputs: 'not-assessed', evidence: valid }
}

// ============================================================================
// Combined Opcode Inspection View
// ============================================================================

/** Combined structural & descriptor view of a single envelope payload. Never implies consensus acceptance. */
export interface OpcodeView {
  readonly descriptor: OpcodeDescriptor
  readonly acceptance: OpcodeAcceptance
  readonly operation: TacitOperation | null
  readonly outputs: readonly OutputCandidate[]
  readonly assetOutputs: readonly AssetOutputWire[] | null
  readonly assetAssociation: AssetAssociation
  readonly leadingAssetOutputs: number
}

/** Inspect a single payload byte-and-wire view without throwing or validating state. */
export function inspectOpcodePayload(
  payload: Uint8Array,
  ctx?: { txid?: string; vout?: number },
): OpcodeView | null {
  if (!(payload instanceof Uint8Array) || payload.length === 0) return null
  const op = payload[0]
  return {
    descriptor: describeOpcode(op),
    acceptance: classifyOpcodeAcceptance(op),
    operation: decodeTacitOperation(payload),
    outputs: outputCandidates(payload),
    assetOutputs: assetOutputWire(payload),
    assetAssociation: candidateAssetAssociation(payload, ctx?.txid, ctx?.vout ?? 0),
    leadingAssetOutputs: tacitOutputCount(op, payload),
  }
}

// ============================================================================
// Pool Spend Preflight (Non-Authoritative)
// ============================================================================

export interface SpendPreflightContext {
  height?: number
  root?: Uint8Array
  ancestryAuthenticated?: boolean
  cryptoAvailable?: boolean
  inputs: readonly { txid: string; vout: number }[]
  outputs: readonly { value: bigint; scriptPubKey: Uint8Array }[]
  vin0TacitOp: boolean
  priorNullifiers: ReadonlySet<string>
  priorClaimedVouts: ReadonlySet<number>
  leafCount: number
}

export interface SpendPreflightDelta {
  nullifiers: readonly string[]
  leaves: readonly Uint8Array[]
  claimedVouts: readonly number[]
}

export type SpendPreflightResult =
  | { status: 'pending'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'proposed'; delta: SpendPreflightDelta }

export function preflightBtcPoolSpend(s: PoolSpend, ctx: SpendPreflightContext): SpendPreflightResult {
  const pending = (reason: string): SpendPreflightResult => ({ status: 'pending', reason })
  const rejected = (reason: string): SpendPreflightResult => ({ status: 'rejected', reason })
  if (ctx.ancestryAuthenticated !== true || ctx.height === undefined || !Number.isSafeInteger(ctx.height))
    return pending('authenticated ancestry and block height required')
  if (ctx.root === undefined || ctx.root.length !== 32) return pending('authenticated anchor root required')
  if (s.hAnchor < ctx.height - 144 || s.hAnchor > ctx.height - 1) return rejected('anchor outside window')
  if (s.bind.length !== 36) return rejected('malformed bind outpoint')
  if (s.bind.some(x => x !== 0)) {
    // Wire bind is the serialized input outpoint order (txid bytes reversed on display).
    const txid = bytesToHex(s.bind.slice(0, 32).reverse())
    const vout = new DataView(s.bind.buffer, s.bind.byteOffset + 32, 4).getUint32(0, true)
    if (!ctx.inputs.some(i => i.txid.toLowerCase() === txid && i.vout === vout)) return rejected('bound outpoint not spent')
  }
  const nfs = s.nullifiers.map(bytesToHex)
  if (new Set(nfs).size !== nfs.length) return rejected('duplicate nullifier')
  if (nfs.some(n => ctx.priorNullifiers.has(n))) return rejected('prior nullifier')
  const claimed: number[] = []
  if (s.exit) {
    if (ctx.vin0TacitOp) return rejected('exit with transparent vin0')
    const out = ctx.outputs[s.exit.exitVout]
    if (!out || ctx.priorClaimedVouts.has(s.exit.exitVout)) return rejected('exit output missing or claimed')
    if (!equalBytes(sha256(out.scriptPubKey), s.exit.destSpkHash)) return rejected('exit script mismatch')
    claimed.push(s.exit.exitVout)
  }
  if (s.want) {
    const out = ctx.outputs[s.want.vout]
    if (!out || ctx.priorClaimedVouts.has(s.want.vout) || claimed.includes(s.want.vout))
      return rejected('want output missing or claimed')
    if (out.value < s.want.value) return rejected('want underpaid')
    if (!equalBytes(sha256(out.scriptPubKey), s.want.spkHash)) return rejected('want script mismatch')
    claimed.push(s.want.vout)
  }
  if (!Number.isSafeInteger(ctx.leafCount) || ctx.leafCount < 0) return pending('authenticated leaf count required')
  if (ctx.leafCount + s.outputs.length > 2 ** 32) return rejected('tree full')
  if (ctx.cryptoAvailable !== true) return pending('pinned cryptographic verification unavailable')
  return { status: 'proposed', delta: { nullifiers: nfs, leaves: s.outputs.map(o => o.leaf.slice()), claimedVouts: claimed } }
}

// ============================================================================
// Shield Ancestry Negative Preflight (SPEC §3.10)
// ============================================================================

export type ShieldHistoryBarReason =
  | 'bridge-ancestor'
  | 'post-cutover-pool-ancestor'
  | 'swap-output'

export type ShieldHistoryResult =
  | { status: 'barred'; reason: ShieldHistoryBarReason; outpoint: string }
  | { status: 'pending'; reason: string; outpoint: string }

export interface ShieldHistorySource {
  fetchTx(txid: string): Promise<BitcoinTx | null>
  confirmedHeight(txid: string): Promise<number | null>
  network: 'mainnet' | 'signet'
}

const POST_CUTOVER_HEIGHT = 978512
const POOL_OUTPUTS = new Set([0x2d, 0x2e, 0x31, 0x32, 0x33, 0x36, 0x3b, 0x3e])

/** Negative-only ancestry walk; cannot establish accepted value, ownership, or a valid shield. */
export async function preflightShieldHistory(
  rootTxid: string,
  rootVout: number,
  source: ShieldHistorySource,
): Promise<ShieldHistoryResult> {
  const root = `${rootTxid.toLowerCase()}:${rootVout}`
  if (!/^[0-9a-fA-F]{64}$/.test(rootTxid) || !Number.isSafeInteger(rootVout) || rootVout < 0)
    return { status: 'pending', reason: 'Invalid root outpoint', outpoint: root }
  const queue: { txid: string; vout: number }[] = [{ txid: rootTxid.toLowerCase(), vout: rootVout }]
  const visited = new Set<string>()
  for (let i = 0; i < queue.length; i++) {
    const { txid, vout } = queue[i]
    const key = `${txid}:${vout}`
    if (visited.has(key)) continue
    visited.add(key)
    let tx: BitcoinTx | null
    try { tx = await source.fetchTx(txid) } catch { tx = null }
    if (!tx || tx.txid.toLowerCase() !== txid || !tx.vout?.[vout])
      return { status: 'pending', reason: 'Missing authenticated ancestor transaction/output', outpoint: key }
    const envelope = canonicalRevealAtInput(tx, 0)
    if (!envelope) return { status: 'pending', reason: 'No canonical transparent ancestor (pool exits need replay)', outpoint: key }
    const op = envelope.opcode
    if (op === 0x65 || op === 0x39)
      return { status: 'barred', reason: 'bridge-ancestor', outpoint: key }
    // A swap hands the receipt back at vout 1 or 2; every other output is not
    // a shield input at any height (SPEC §3.10 / upstream requireShieldInput).
    if ((op === 0x32 || op === 0x33) && vout !== 1 && vout !== 2)
      return { status: 'barred', reason: 'swap-output', outpoint: key }
    if (POOL_OUTPUTS.has(op)) {
      if (source.network === 'mainnet') {
        let height: number | null
        try { height = await source.confirmedHeight(txid) } catch { height = null }
        if (height === null || !Number.isSafeInteger(height))
          return { status: 'pending', reason: 'Missing authenticated pool/farm confirmation height', outpoint: key }
        if (height > POST_CUTOVER_HEIGHT)
          return { status: 'barred', reason: 'post-cutover-pool-ancestor', outpoint: key }
      }
      return { status: 'pending', reason: 'Pool/farm output requires ordered acceptance records', outpoint: key }
    }
    if (op === 0x21 && decodeCetch(envelope.payload)) {
      if (vout !== 0) return { status: 'pending', reason: 'Etch supply note is output zero', outpoint: key }
      continue
    }
    if (op === 0x28)
      return { status: 'pending', reason: 'Fair-launch mint needs ordered cap, depth and proof verification', outpoint: key }
    if (op === 0x24) {
      const mint = decodeMint(envelope.payload)
      if (!mint) return { status: 'pending', reason: 'Malformed mint ancestor', outpoint: key }
      if (vout !== 0) return { status: 'pending', reason: 'Mint note is output zero', outpoint: key }
      queue.push({ txid: bytesToHex(mint.etchTxid), vout: 0 })
      continue
    }
    let positions: number[] | null = null
    if (op === 0x22 || op === 0x23 || op === 0x39 || op === 0x25) {
      const wire = op === 0x39 ? decodeBoundTransfer(envelope.payload)
        : op === 0x25 ? decodeBurn(envelope.payload) : decodeTransfer(envelope.payload)
      if (wire) positions = tx.vin.slice(1).map((_, index) => index + 1)
    } else if (op === 0x26 || op === 0x3c || op === 0x37 || op === 0x3d) {
      const wire = op === 0x37 || op === 0x3d
        ? decodeAtomicVariableTransfer(envelope.payload) : decodeAtomicTransfer(envelope.payload)
      if (wire && wire.assetInputCount < tx.vin.length)
        positions = Array.from({ length: wire.assetInputCount }, (_, index) => index + 1)
    } else if (op === 0x5b || op === 0x5c) {
      const wire = decodePreauthBid(envelope.payload)
      if (wire && wire.assetInputCount < tx.vin.length)
        positions = Array.from({ length: wire.assetInputCount }, (_, index) => index + 1)
    }
    if (!positions) return { status: 'pending', reason: 'Unsupported or malformed ancestor wire/input roles', outpoint: key }
    if (positions.length === 0) return { status: 'pending', reason: 'No decoded asset inputs for this ancestor', outpoint: key }
    if (!assetOutputWire(envelope.payload)?.some(output => output.vout === vout))
      return { status: 'pending', reason: 'No structurally decoded note at ancestor output', outpoint: key }
    for (const position of positions) {
      const input = tx.vin[position]
      if (!input?.txid || !Number.isSafeInteger(input.vout) || input.vout! < 0)
        return { status: 'pending', reason: 'Missing asset ancestor outpoint', outpoint: key }
      queue.push({ txid: input.txid.toLowerCase(), vout: input.vout! })
    }
  }
  return { status: 'pending', reason: 'No excluded ancestor found; note validity and shield proof still unchecked', outpoint: root }
}

// ============================================================================
// Pool Carrier Selection Order (SPEC §3.10)
// ============================================================================

/** Captured per-input envelope, independent of protocol acceptance. */
export interface CarrierRecord {
  vin: number
  payload: Uint8Array
  opcodeByte: number
  canonicalFrame: boolean
}

export type PoolCarrierDisposition =
  | 'candidate-shield'
  | 'candidate-spend'
  | 'candidate-aggregate'
  | 'suppressed-by-shield'
  | 'invalid-position'
  | 'noncanonical'
  | 'not-pool'

export interface PoolCarrierSelection {
  vin: number
  opcodeByte: number
  disposition: PoolCarrierDisposition
}

/** Upstream SPEC §3.10 selection order only; archival classifier without proof/state validation. */
export function selectPoolCarrierRecords(records: readonly CarrierRecord[]): PoolCarrierSelection[] {
  const first = records.find(record => record.vin === 0)
  const shieldAtZero = first?.canonicalFrame && first.opcodeByte === 0x6C
  return [...records].sort((a, b) => a.vin - b.vin).map(record => {
    let disposition: PoolCarrierDisposition = 'not-pool'
    if ([0x6C, 0x6D, 0x6E].includes(record.opcodeByte)) {
      if (!record.canonicalFrame) disposition = 'noncanonical'
      else if (shieldAtZero) disposition = record.vin === 0 ? 'candidate-shield' : 'suppressed-by-shield'
      else if (record.opcodeByte === 0x6C || (record.opcodeByte === 0x6E && record.vin === 0)) disposition = 'invalid-position'
      else disposition = record.opcodeByte === 0x6D ? 'candidate-spend' : 'candidate-aggregate'
    }
    return { vin: record.vin, opcodeByte: record.opcodeByte, disposition }
  })
}
