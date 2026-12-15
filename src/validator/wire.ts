import { secp256k1 } from '@noble/curves/secp256k1'
import { equals as equalBytes } from 'multiformats/bytes'
import { sha256 } from '@noble/hashes/sha2'
import { concatBytes } from '@noble/hashes/utils'
import { bytesToHex, hexToBytes, reverseBytes } from '../common/codec.ts'
import type { Asset } from '../common/types.ts'

// Local byte-registry status labels; consensus acceptance requires state replay.
export type OpcodeStatus = 'shipped' | 'drafted' | 'reserved' | 'free'

export interface OpcodeInfo {
  value: number
  name: string
  status: OpcodeStatus
  source: string
}

/**
 * Known assigned and reserved bytes from the consolidated SPEC.md §3.9 map.
 * Source sections identify the current consolidated description, not activation.
 */
export const OPCODES_INFO: Record<string, OpcodeInfo> = {
  // ── Core and historically relevant bytes ──
  CETCH:            { value: 0x21, name: 'T_CETCH',      status: 'shipped', source: 'SPEC §3.4' },
  CXFER_BPP:        { value: 0x22, name: 'T_CXFER_BPP',  status: 'shipped', source: 'SPEC §3.4' },
  CXFER:            { value: 0x23, name: 'T_CXFER',      status: 'shipped', source: 'SPEC §3.4' },
  T_MINT:           { value: 0x24, name: 'T_MINT',       status: 'shipped', source: 'SPEC §3.4' },
  T_BURN:           { value: 0x25, name: 'T_BURN',       status: 'shipped', source: 'SPEC §3.4' },
  T_AXFER:          { value: 0x26, name: 'T_AXFER',      status: 'shipped', source: 'SPEC §3.4' },
  T_PETCH:          { value: 0x27, name: 'T_PETCH',      status: 'shipped', source: 'SPEC §3.4' },
  T_PMINT:          { value: 0x28, name: 'T_PMINT',      status: 'shipped', source: 'SPEC §3.4' },
  T_DEPOSIT:        { value: 0x29, name: 'T_DEPOSIT',    status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_WITHDRAW:       { value: 0x2A, name: 'T_WITHDRAW',   status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_DROP:           { value: 0x2B, name: 'T_DROP',       status: 'shipped', source: 'SPEC §§3.7–3.8 (shared byte)' },
  T_DCLAIM:         { value: 0x2C, name: 'T_DCLAIM',     status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_AXFER_VAR:      { value: 0x37, name: 'T_AXFER_VAR',  status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_WRAPPER_ATTEST: { value: 0x38, name: 'T_WRAPPER_ATTEST', status: 'shipped', source: 'SPEC §3.8 (legacy)' },

  // ── Trading, AMM and farm bytes ──
  T_LP_ADD:         { value: 0x2D, name: 'T_LP_ADD',         status: 'shipped', source: 'SPEC §3.5' },
  T_LP_REMOVE:      { value: 0x2E, name: 'T_LP_REMOVE',      status: 'shipped', source: 'SPEC §3.5' },
  T_SWAP_BATCH:     { value: 0x2F, name: 'T_SWAP_BATCH',     status: 'shipped', source: 'SPEC §3.5' },
  T_INTENT_ATTEST:  { value: 0x30, name: 'T_INTENT_ATTEST',  status: 'reserved', source: 'SPEC §3.9' },
  T_PROTOCOL_FEE_CLAIM: { value: 0x31, name: 'T_PROTOCOL_FEE_CLAIM', status: 'shipped', source: 'SPEC §3.5' },
  T_SWAP_VAR:       { value: 0x32, name: 'T_SWAP_VAR',       status: 'shipped', source: 'SPEC §3.5' },
  T_SWAP_ROUTE:     { value: 0x33, name: 'T_SWAP_ROUTE',     status: 'shipped', source: 'SPEC §3.5' },
  T_FARM_INIT:      { value: 0x34, name: 'T_FARM_INIT',      status: 'shipped', source: 'SPEC §3.5' },
  T_LP_BOND:        { value: 0x35, name: 'T_LP_BOND',        status: 'shipped', source: 'SPEC §3.5' },
  T_LP_UNBOND:      { value: 0x36, name: 'T_LP_UNBOND',      status: 'shipped', source: 'SPEC §3.5' },
  T_CXFER_BOUND:    { value: 0x39, name: 'T_CXFER_BOUND',    status: 'shipped', source: 'SPEC §3.4' },
  T_RANGE_ATTEST:   { value: 0x3A, name: 'T_RANGE_ATTEST',   status: 'reserved', source: 'SPEC §3.9' },
  T_LP_HARVEST:     { value: 0x3B, name: 'T_LP_HARVEST',     status: 'shipped', source: 'SPEC §3.5' },
  T_AXFER_BPP:      { value: 0x3C, name: 'T_AXFER_BPP',      status: 'shipped', source: 'SPEC §3.5' },
  T_AXFER_VAR_BPP:  { value: 0x3D, name: 'T_AXFER_VAR_BPP',  status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_FARM_REFUND:    { value: 0x3E, name: 'T_FARM_REFUND',    status: 'shipped', source: 'SPEC §3.5' },

  // ── Reserved range-LP slots ──
  T_LP_ADD_RANGE:    { value: 0x3F, name: 'T_LP_ADD_RANGE',    status: 'reserved', source: 'SPEC §3.9' },
  T_LP_REMOVE_RANGE: { value: 0x40, name: 'T_LP_REMOVE_RANGE', status: 'reserved', source: 'SPEC §3.9' },
  T_LP_REPOSITION:   { value: 0x41, name: 'T_LP_REPOSITION',   status: 'reserved', source: 'SPEC §3.9' },
  T_LP_MIGRATE_V:    { value: 0x42, name: 'T_LP_MIGRATE_V',    status: 'reserved', source: 'SPEC §3.9' },

  // ── Legacy slot operations and reserved cBTC slots ──
  T_SLOT_MINT:              { value: 0x43, name: 'T_SLOT_MINT',              status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_SLOT_BURN:              { value: 0x44, name: 'T_SLOT_BURN',              status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_SLOT_ROTATE:            { value: 0x45, name: 'T_SLOT_ROTATE',            status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_SLOT_SPLIT:             { value: 0x46, name: 'T_SLOT_SPLIT',             status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_SLOT_MERGE:             { value: 0x47, name: 'T_SLOT_MERGE',             status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_SLOT_NOTE:              { value: 0x48, name: 'T_SLOT_NOTE',              status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_DEPOSIT:       { value: 0x49, name: 'T_CBTC_TAC_DEPOSIT',       status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_WITHDRAW:      { value: 0x4A, name: 'T_CBTC_TAC_WITHDRAW',      status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_FORCE_CLOSE:   { value: 0x4B, name: 'T_CBTC_TAC_FORCE_CLOSE',   status: 'reserved', source: 'SPEC §3.9' },
  T_CTAC_LIEN_CLAIM:        { value: 0x4C, name: 'T_CTAC_LIEN_CLAIM',        status: 'reserved', source: 'SPEC §3.9' },
  T_SLOT_FRACTIONALIZE:     { value: 0x4D, name: 'T_SLOT_FRACTIONALIZE',     status: 'reserved', source: 'SPEC §3.9' },
  T_SLOT_RECONSOLIDATE:     { value: 0x4E, name: 'T_SLOT_RECONSOLIDATE',     status: 'reserved', source: 'SPEC §3.9' },
  T_CTAC_LIEN_SPLIT:        { value: 0x4F, name: 'T_CTAC_LIEN_SPLIT',        status: 'reserved', source: 'SPEC §3.9' },

  // ── Reserved former atomic cBTC.tac proposals ──
  T_CBTC_TAC_DEPOSIT_ATOMIC:  { value: 0x57, name: 'T_CBTC_TAC_DEPOSIT_ATOMIC',  status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_WITHDRAW_ATOMIC: { value: 0x58, name: 'T_CBTC_TAC_WITHDRAW_ATOMIC', status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_TOP_UP:          { value: 0x59, name: 'T_CBTC_TAC_TOP_UP',          status: 'reserved', source: 'SPEC §3.9' },
  T_CBTC_TAC_BOND_RELEASE:    { value: 0x5A, name: 'T_CBTC_TAC_BOND_RELEASE',    status: 'reserved', source: 'SPEC §3.9' },

  // ── Preauth bid opcodes ──
  T_PREAUTH_BID:     { value: 0x5B, name: 'T_PREAUTH_BID',     status: 'shipped', source: 'SPEC §3.5' },
  T_PREAUTH_BID_VAR: { value: 0x5C, name: 'T_PREAUTH_BID_VAR', status: 'shipped', source: 'SPEC §3.5' },

  // ── Reserved preauth follow-ups ──
  T_PREAUTH_BID_BATCH: { value: 0x5D, name: 'T_PREAUTH_BID_BATCH', status: 'reserved', source: 'SPEC §3.9' },
  T_PREAUTH_MATCH:     { value: 0x5E, name: 'T_PREAUTH_MATCH',     status: 'reserved', source: 'SPEC §3.9' },

  // ── Cross-chain, self-custody locks and Bitcoin-native shielded pool ──
  T_BRIDGE_DEPOSIT:  { value: 0x60, name: 'T_BRIDGE_DEPOSIT', status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_BRIDGE_BURN:     { value: 0x61, name: 'T_BRIDGE_BURN', status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_BRIDGE_ROTATE:   { value: 0x62, name: 'T_BRIDGE_ROTATE', status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_BRIDGE_EXPORT:   { value: 0x63, name: 'T_BRIDGE_EXPORT', status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_BRIDGE_IMPORT:   { value: 0x64, name: 'T_BRIDGE_IMPORT', status: 'shipped', source: 'SPEC §3.8 (legacy)' },
  T_CROSSOUT_MINT:   { value: 0x65, name: 'T_CROSSOUT_MINT', status: 'shipped', source: 'SPEC §3.7' },
  T_CBTC_LOCK:       { value: 0x66, name: 'T_CBTC_LOCK', status: 'shipped', source: 'SPEC §3.6' },
  T_CBTC_REDEEM:     { value: 0x67, name: 'T_CBTC_REDEEM', status: 'shipped', source: 'SPEC §3.6' },
  T_BTC_CALL:        { value: 0x68, name: 'T_BTC_CALL', status: 'shipped', source: 'SPEC §3.7' },
  T_ETH_CALL:        { value: 0x69, name: 'T_ETH_CALL', status: 'shipped', source: 'SPEC §3.7' },
  T_BTC_SHIELD:      { value: 0x6C, name: 'T_BTC_SHIELD', status: 'shipped', source: 'SPEC §3.10' },
  T_BTC_SPEND:       { value: 0x6D, name: 'T_BTC_SPEND', status: 'shipped', source: 'SPEC §3.10' },
  T_BTC_AGG:         { value: 0x6E, name: 'T_BTC_AGG', status: 'shipped', source: 'SPEC §3.9–3.10' },
} as const

/** Map opcode names to their byte values (for fast lookup) */
export const OPCODES: Record<string, number> = Object.fromEntries(
  Object.entries(OPCODES_INFO).map(([key, info]) => [key, info.value])
) as Record<string, number>

/** Map opcode byte values to their display names */
export const OPCODE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(OPCODES_INFO).map(([, info]) => [info.value, info.name])
) as Record<number, string>

/** Protocol assignment metadata; does not imply that dag-tacit validates this operation. */
export const OPCODE_INFO_BY_BYTE: ReadonlyMap<number, OpcodeInfo> = new Map(
  Object.values(OPCODES_INFO).map(info => [info.value, info])
)

export function opcodeInfo(byte: number): OpcodeInfo | undefined {
  return OPCODE_INFO_BY_BYTE.get(byte)
}

export type OpcodeFamily =
  | 'issuance'
  | 'transfer'
  | 'trade'
  | 'amm'
  | 'farm'
  | 'bridge'
  | 'btc-pool'
  | 'legacy'
  | 'reserved'
  | 'unknown'

export interface OpcodeDescriptor {
  readonly byte: number
  readonly hex: string
  readonly name: string | null
  readonly family: OpcodeFamily
  readonly status: OpcodeStatus
  readonly source: string | null
  readonly active: boolean
}

const FAMILY_BY_BYTE = new Map<number, OpcodeFamily>([
  ...([0x21, 0x24, 0x25, 0x27, 0x28] as const).map(b => [b, 'issuance'] as const),
  ...([0x22, 0x23, 0x39] as const).map(b => [b, 'transfer'] as const),
  ...([0x26, 0x3c, 0x5b, 0x5c] as const).map(b => [b, 'trade'] as const),
  ...([0x2d, 0x2e, 0x2f, 0x31, 0x32, 0x33] as const).map(b => [b, 'amm'] as const),
  ...([0x34, 0x35, 0x36, 0x3b, 0x3e] as const).map(b => [b, 'farm'] as const),
  ...([0x2b, 0x65, 0x66, 0x67, 0x68, 0x69] as const).map(b => [b, 'bridge'] as const),
  ...([0x6c, 0x6d, 0x6e] as const).map(b => [b, 'btc-pool'] as const),
])

function assertOpcodeByte(byte: number): void {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError('opcode must be a byte')
  }
}

/** Semantic family classification for an opcode byte (descriptor lookup only). */
export function opcodeFamily(byte: number): OpcodeFamily {
  assertOpcodeByte(byte)
  const info = opcodeInfo(byte)
  if (!info || info.status === 'free') return 'unknown'
  if (info.status === 'reserved') return 'reserved'
  if (info.source.includes('(legacy)')) return 'legacy'
  return FAMILY_BY_BYTE.get(byte) ?? 'unknown'
}

/** Structured descriptor for any byte `0x00..0xff`. Does not establish protocol acceptance. */
export function describeOpcode(byte: number): OpcodeDescriptor {
  assertOpcodeByte(byte)
  const info = opcodeInfo(byte)
  const status: OpcodeStatus = info?.status ?? 'free'
  return {
    byte,
    hex: `0x${byte.toString(16).padStart(2, '0')}`,
    name: info?.name ?? null,
    family: opcodeFamily(byte),
    status,
    source: info?.source ?? null,
    active: status === 'shipped' || status === 'drafted',
  }
}

/** Array of all shipped opcode entries */
export const SHIPPED_OPCODES: OpcodeInfo[] = Object.values(OPCODES_INFO)
  .filter(info => info.status === 'shipped')

// ============================================================================
// Wire-Only Decoders: Issuance, Transfers, Atomic Trades, Bids & Legacy Ops
// Parsing validates structural framing only — never commitments, signatures,
// rangeproofs, or consensus acceptance.
// ============================================================================

interface ConfidentialOutput {
  commitment: Uint8Array
  encryptedAmount: Uint8Array
}

function parseOutputs(payload: Uint8Array, start: number, count: number): ConfidentialOutput[] {
  const outputs: ConfidentialOutput[] = []
  for (let i = 0; i < count; i++) {
    const offset = start + 41 * i
    outputs.push({
      commitment: payload.slice(offset, offset + 33),
      encryptedAmount: payload.slice(offset + 33, offset + 41),
    })
  }
  return outputs
}

// ── T_MINT (0x24) ────────────────────────────────────────────────────────────

export interface MintPayload {
  assetId: Uint8Array
  etchTxid: Uint8Array
  commitment: Uint8Array
  encryptedAmount: Uint8Array
  rangeproof: Uint8Array
  issuerSig: Uint8Array
}

/** SPEC §3.4 T_MINT wire fields; parsing does not verify the issuer signature or rangeproof. */
export function decodeMint(payload: Uint8Array): MintPayload | null {
  if (payload[0] !== 0x24 || payload.length < 1 + 32 + 32 + 33 + 8 + 2 + 64) return null
  const proofLength = payload[106] | (payload[107] << 8)
  if (payload.length !== 108 + proofLength + 64) return null
  return {
    assetId: payload.slice(1, 33),
    etchTxid: payload.slice(33, 65),
    commitment: payload.slice(65, 98),
    encryptedAmount: payload.slice(98, 106),
    rangeproof: payload.slice(108, 108 + proofLength),
    issuerSig: payload.slice(108 + proofLength),
  }
}

// ── T_PMINT (0x28) ───────────────────────────────────────────────────────────

export interface PmintPayload {
  assetId: Uint8Array
  etchTxid: Uint8Array
  commitment: Uint8Array
  amount: bigint
  blinding: Uint8Array
}

/** T_PMINT §3.4 exact wire form; cap, window and commitment validity need state/proof checks. */
export function decodePmint(payload: Uint8Array): PmintPayload | null {
  if (payload.length !== 138 || payload[0] !== 0x28) return null
  const amount = new DataView(payload.buffer, payload.byteOffset + 98, 8).getBigUint64(0, true)
  if (amount === 0n || !payload.subarray(106, 138).some(byte => byte !== 0)) return null
  return {
    assetId: payload.slice(1, 33),
    etchTxid: payload.slice(33, 65),
    commitment: payload.slice(65, 98),
    amount,
    blinding: payload.slice(106, 138),
  }
}

// ── T_BURN (0x25) ────────────────────────────────────────────────────────────

export interface BurnPayload {
  assetId: Uint8Array
  burnedAmount: bigint
  kernelSig: Uint8Array
  outputs: ConfidentialOutput[]
  rangeproof: Uint8Array | null
}

/** SPEC §3.4 T_BURN wire shape. Does not verify the kernel, proof or spent asset state. */
export function decodeBurn(payload: Uint8Array): BurnPayload | null {
  if (payload[0] !== 0x25 || payload.length < 106) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const n = payload[105]
  if (n !== 0 && n !== 1 && n !== 2 && n !== 4 && n !== 8) return null
  const outputEnd = 106 + 41 * n
  if (payload.length < outputEnd) return null
  const outputs = parseOutputs(payload, 106, n)
  let rangeproof: Uint8Array | null = null
  if (n === 0) {
    if (payload.length !== outputEnd) return null
  } else {
    if (payload.length < outputEnd + 2) return null
    const length = view.getUint16(outputEnd, true)
    if (payload.length !== outputEnd + 2 + length) return null
    rangeproof = payload.slice(outputEnd + 2)
  }
  return {
    assetId: payload.slice(1, 33),
    burnedAmount: view.getBigUint64(33, true),
    kernelSig: payload.slice(41, 105),
    outputs,
    rangeproof,
  }
}

// ── Transfers (0x22, 0x23, 0x39) ─────────────────────────────────────────────

export interface BoundTransferOutput {
  commitment: Uint8Array
  encryptedAmount: Uint8Array
}

export interface BoundTransfer {
  targetChainBinding: Uint8Array
  assetId: Uint8Array
  kernelSig: Uint8Array
  outputs: BoundTransferOutput[]
  rangeproof: Uint8Array
}

export interface Transfer {
  opcode: 0x22 | 0x23
  assetId: Uint8Array
  kernelSig: Uint8Array
  outputs: BoundTransferOutput[]
  rangeproof: Uint8Array
}

function decodeTransferBody(payload: Uint8Array, start: number): Omit<BoundTransfer, 'targetChainBinding'> | null {
  const nOffset = start + 32 + 64
  if (payload.length < nOffset + 1) return null
  const n = payload[nOffset]
  if (n !== 1 && n !== 2 && n !== 4 && n !== 8) return null
  const outputStart = nOffset + 1
  const proofLengthOffset = outputStart + 41 * n
  if (payload.length < proofLengthOffset + 2) return null
  const proofLength = payload[proofLengthOffset] | (payload[proofLengthOffset + 1] << 8)
  if (payload.length !== proofLengthOffset + 2 + proofLength) return null
  return {
    assetId: payload.slice(start, start + 32),
    kernelSig: payload.slice(start + 32, nOffset),
    outputs: parseOutputs(payload, outputStart, n),
    rangeproof: payload.slice(proofLengthOffset + 2),
  }
}

/** SPEC §3.4: 0x22/0x23 share an exact structural layout, not a proof verdict. */
export function decodeTransfer(payload: Uint8Array): Transfer | null {
  if (payload[0] !== 0x22 && payload[0] !== 0x23) return null
  const body = decodeTransferBody(payload, 1)
  return body ? { opcode: payload[0] as 0x22 | 0x23, ...body } : null
}

/** SPEC §3.4: 0x39 ‖ binding(32) ‖ asset(32) ‖ kernel(64) ‖ N(1) ‖ outputs(41*N) ‖ proof_len(2 LE) ‖ proof. */
export function decodeBoundTransfer(payload: Uint8Array): BoundTransfer | null {
  if (payload[0] !== 0x39) return null
  const body = decodeTransferBody(payload, 33)
  return body ? { targetChainBinding: payload.slice(1, 33), ...body } : null
}

// ── Atomic Transfers & Variable Trades (0x26, 0x3C, 0x37, 0x3D) ──────────────

export interface AtomicTransferPayload {
  opcode: 0x26 | 0x3c
  assetId: Uint8Array
  assetInputCount: number
  kernelSig: Uint8Array
  outputs: ConfidentialOutput[]
  rangeproof: Uint8Array
}

/** SPEC §3.5 atomic transfer wire fields; BTC funding inputs are not asset inputs. */
export function decodeAtomicTransfer(payload: Uint8Array): AtomicTransferPayload | null {
  if (payload[0] !== 0x26 && payload[0] !== 0x3c) return null
  if (payload.length < 99 || payload[33] < 1) return null
  const n = payload[98]
  if (n !== 1 && n !== 2 && n !== 4 && n !== 8) return null
  const proofOffset = 99 + 41 * n
  if (payload.length < proofOffset + 2) return null
  const proofLength = payload[proofOffset] | (payload[proofOffset + 1] << 8)
  if (payload.length !== proofOffset + 2 + proofLength) return null
  return {
    opcode: payload[0] as 0x26 | 0x3c,
    assetId: payload.slice(1, 33),
    assetInputCount: payload[33],
    kernelSig: payload.slice(34, 98),
    outputs: parseOutputs(payload, 99, n),
    rangeproof: payload.slice(proofOffset + 2),
  }
}

/** SPEC §3.1: only the first asset_input_count inputs after the reveal are asset inputs. */
export function atomicAssetInputPositions(payload: Uint8Array, vinCount: number): number[] | null {
  const decoded = decodeAtomicTransfer(payload)
  if (!decoded || !Number.isSafeInteger(vinCount) || decoded.assetInputCount >= vinCount) return null
  return Array.from({ length: decoded.assetInputCount }, (_, i) => i + 1)
}

/** Upstream §3.5 variable atomic trade: one asset input, two notes at vout 0 and 2. */
export function decodeAtomicVariableTransfer(payload: Uint8Array):
  (Omit<AtomicTransferPayload, 'opcode'> & { opcode: 0x37 | 0x3d }) | null {
  if (payload[0] !== 0x37 && payload[0] !== 0x3d) return null
  const translated = payload.slice()
  translated[0] = 0x26
  const decoded = decodeAtomicTransfer(translated)
  if (!decoded || decoded.assetInputCount !== 1 || decoded.outputs.length !== 2) return null
  return { ...decoded, opcode: payload[0] as 0x37 | 0x3d }
}

// ── Preauthorized Bids (0x5B, 0x5C) ──────────────────────────────────────────

export interface PreauthBidPayload {
  opcode: 0x5b | 0x5c
  assetId: Uint8Array
  assetInputCount: number
  inlineContext: Uint8Array
  kernelSig: Uint8Array
  recipientCommitment: Uint8Array
  sellerChange: ConfidentialOutput | null
  rangeproof: Uint8Array
}

/** §3.5 preauthorized bid wire shape; OP_RETURN binding, signatures and fills need further checks. */
export function decodePreauthBid(payload: Uint8Array): PreauthBidPayload | null {
  const op = payload[0]
  if (op !== 0x5b && op !== 0x5c) return null
  const inlineBytes = op === 0x5b ? 97 : 134
  const contextStart = 34
  const kernelStart = contextStart + inlineBytes
  const nOffset = kernelStart + 64
  if (payload.length < nOffset + 1 + 33 + 2 || payload[33] < 1) return null
  if (op === 0x5c) {
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
    const maxFill = view.getBigUint64(91, true)
    const fillAmount = view.getBigUint64(107, true)
    const decimalsScale = payload[167]
    if (decimalsScale > 32 || fillAmount === 0n || fillAmount > maxFill) return null
  }
  const n = payload[nOffset]
  if (n !== 1 && n !== 2) return null
  let p = nOffset + 1
  const recipientCommitment = payload.slice(p, p + 33)
  p += 33
  let sellerChange: PreauthBidPayload['sellerChange'] = null
  if (n === 2) {
    if (payload.length < p + 41 + 2) return null
    sellerChange = {
      commitment: payload.slice(p, p + 33),
      encryptedAmount: payload.slice(p + 33, p + 41),
    }
    p += 41
  }
  if (payload.length < p + 2) return null
  const rpLen = payload[p] | (payload[p + 1] << 8)
  if (payload.length !== p + 2 + rpLen) return null
  return {
    opcode: op,
    assetId: payload.slice(1, 33),
    assetInputCount: payload[33],
    inlineContext: payload.slice(contextStart, kernelStart),
    kernelSig: payload.slice(kernelStart, nOffset),
    recipientCommitment,
    sellerChange,
    rangeproof: payload.slice(p + 2),
  }
}


// ── §3.5 AMM / LP / Farm Wire Decoders (0x2D–0x35, 0x3B, 0x3E) ──────────────

const XCURVE_PROOF_LEN_AMM = 169
const AMM_FEE_BPS_MAX = 1000
const SWAP_ROUTE_N_HOPS_MAX = 4
const SWAP_BATCH_N_MAX = 16

function isZeroBytes(bytes: Uint8Array): boolean {
  return bytes.every(byte => byte === 0)
}

function isCompressedSecp(bytes: Uint8Array): boolean {
  try {
    secp256k1.ProjectivePoint.fromHex(bytes)
    return true
  } catch {
    return false
  }
}

class WireReader {
  offset = 0
  constructor(readonly payload: Uint8Array) {}
  take(length: number): Uint8Array | null {
    if (this.offset + length > this.payload.length) return null
    const value = this.payload.slice(this.offset, this.offset + length)
    this.offset += length
    return value
  }
  u8(): number | null { return this.take(1)?.[0] ?? null }
  u16(): number | null {
    const b = this.take(2)
    return b ? b[0]! | (b[1]! << 8) : null
  }
  u32(): number | null {
    const b = this.take(4)
    return b ? (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0 : null
  }
  u64(): bigint | null {
    const b = this.take(8)
    if (!b) return null
    let value = 0n
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(b[i]!)
    return value
  }
  u128(): bigint | null {
    const b = this.take(16)
    if (!b) return null
    let value = 0n
    for (let i = 15; i >= 0; i--) value = (value << 8n) | BigInt(b[i]!)
    return value
  }
  done(): boolean { return this.offset === this.payload.length }
}

function wireText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}

export interface LpAddWire {
  variant: 0 | 1
  assetA: Uint8Array
  assetB: Uint8Array
  deltaA: bigint
  deltaB: bigint
  shareAmount: bigint
  shareCSecp: Uint8Array
  shareCBjj: Uint8Array
  shareXcurveSigma: Uint8Array
  kernelSigA: Uint8Array
  kernelSigB: Uint8Array
  shareR: Uint8Array
  expiryHeight: number
  refundABlinding: Uint8Array
  refundBBlinding: Uint8Array
  feeBps?: number
  vkCid?: string
  ceremonyCid?: string
  arbiterPubkeys?: Uint8Array[]
  arbiterThresholdM?: number
  launcherSigs?: Uint8Array[]
  protocolFeeAddress?: Uint8Array
  protocolFeeBps?: number
  poolMetaUri?: string
  poolCapabilityFlags?: number
}

/** §3.5 T_LP_ADD variants 0 (add) and 1 (POOL_INIT), including both refund tails. */
export function decodeLpAddWire(payload: Uint8Array): LpAddWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 484 || payload[0] !== 0x2d) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x2d) return null
  const variant = r.u8()
  if (variant !== 0 && variant !== 1) return null
  const assetA = r.take(32), assetB = r.take(32)
  const deltaA = r.u64(), deltaB = r.u64(), shareAmount = r.u64()
  const shareCSecp = r.take(33), shareCBjj = r.take(32), shareXcurveSigma = r.take(XCURVE_PROOF_LEN_AMM)
  const kernelSigA = r.take(64), kernelSigB = r.take(64), shareR = r.take(32)
  if (!assetA || !assetB || deltaA === null || deltaB === null || shareAmount === null ||
      !shareCSecp || !shareCBjj || !shareXcurveSigma || !kernelSigA || !kernelSigB || !shareR) return null
  if (!isCompressedSecp(shareCSecp)) return null
  const decoded: LpAddWire = {
    variant, assetA, assetB, deltaA, deltaB, shareAmount,
    shareCSecp, shareCBjj, shareXcurveSigma, kernelSigA, kernelSigB, shareR,
    expiryHeight: 0,
    refundABlinding: new Uint8Array(), refundBBlinding: new Uint8Array(),
  }
  if (variant === 1) {
    const feeBps = r.u16()
    if (feeBps === null || feeBps > AMM_FEE_BPS_MAX) return null
    const vkLen = r.u8()
    if (vkLen === null || vkLen < 1 || vkLen > 64) return null
    const vkCidBytes = r.take(vkLen)
    const ceremonyLen = r.u8()
    if (ceremonyLen === null || ceremonyLen < 1 || ceremonyLen > 64) return null
    const ceremonyCidBytes = r.take(ceremonyLen)
    const arbiterCount = r.u8(), arbiterThresholdM = r.u8()
    if (!vkCidBytes || !ceremonyCidBytes || arbiterCount === null || arbiterThresholdM === null) return null
    if (arbiterCount > 16 || (arbiterCount === 0 && arbiterThresholdM !== 0) ||
        (arbiterCount > 0 && (arbiterThresholdM < 1 || arbiterThresholdM > arbiterCount))) return null
    const arbiterPubkeys: Uint8Array[] = []
    for (let i = 0; i < arbiterCount; i++) {
      const pubkey = r.take(33)
      if (!pubkey || !isCompressedSecp(pubkey)) return null
      arbiterPubkeys.push(pubkey)
    }
    const launcherSigCount = r.u8()
    if (launcherSigCount === null || launcherSigCount > 2) return null
    const launcherSigs: Uint8Array[] = []
    for (let i = 0; i < launcherSigCount; i++) {
      const sig = r.take(64)
      if (!sig) return null
      launcherSigs.push(sig)
    }
    const protocolFeeAddress = r.take(33), protocolFeeBps = r.u16()
    if (!protocolFeeAddress || protocolFeeBps === null || protocolFeeBps > AMM_FEE_BPS_MAX) return null
    const feeAddressIsZero = isZeroBytes(protocolFeeAddress)
    if (!feeAddressIsZero && !isCompressedSecp(protocolFeeAddress)) return null
    if ((protocolFeeBps > 0 && feeAddressIsZero) || (!feeAddressIsZero && protocolFeeBps === 0)) return null
    const metaLen = r.u8()
    if (metaLen === null) return null
    const metaUriBytes = r.take(metaLen)
    const poolCapabilityFlags = r.u8()
    if (!metaUriBytes || poolCapabilityFlags === null || (poolCapabilityFlags & 0x04) !== 0) return null
    decoded.feeBps = feeBps
    decoded.vkCid = wireText(vkCidBytes)
    decoded.ceremonyCid = wireText(ceremonyCidBytes)
    decoded.arbiterPubkeys = arbiterPubkeys
    decoded.arbiterThresholdM = arbiterThresholdM
    decoded.launcherSigs = launcherSigs
    decoded.protocolFeeAddress = protocolFeeAddress
    decoded.protocolFeeBps = protocolFeeBps
    decoded.poolMetaUri = wireText(metaUriBytes)
    decoded.poolCapabilityFlags = poolCapabilityFlags
  }
  const expiryHeight = r.u32(), refundABlinding = r.take(32), refundBBlinding = r.take(32)
  if (expiryHeight === null || !refundABlinding || !refundBBlinding || !r.done()) return null
  decoded.expiryHeight = expiryHeight
  decoded.refundABlinding = refundABlinding
  decoded.refundBBlinding = refundBBlinding
  return decoded
}

export interface LpRemoveWire {
  assetA: Uint8Array
  assetB: Uint8Array
  shareAmount: bigint
  deltaA: bigint
  deltaB: bigint
  recvACSecp: Uint8Array
  recvACBjj: Uint8Array
  recvAXcurveSigma: Uint8Array
  recvBCSecp: Uint8Array
  recvBCBjj: Uint8Array
  recvBXcurveSigma: Uint8Array
  kernelSigLp: Uint8Array
  rRecvA: Uint8Array
  rRecvB: Uint8Array
  proof: Uint8Array
}

/** §3.5 T_LP_REMOVE exact layout: fixed 687-byte prefix plus non-empty proof. */
export function decodeLpRemoveWire(payload: Uint8Array): LpRemoveWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 688 || payload[0] !== 0x2e) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x2e) return null
  const assetA = r.take(32), assetB = r.take(32)
  const shareAmount = r.u64(), deltaA = r.u64(), deltaB = r.u64()
  const recvACSecp = r.take(33), recvACBjj = r.take(32), recvAXcurveSigma = r.take(XCURVE_PROOF_LEN_AMM)
  const recvBCSecp = r.take(33), recvBCBjj = r.take(32), recvBXcurveSigma = r.take(XCURVE_PROOF_LEN_AMM)
  const kernelSigLp = r.take(64), rRecvA = r.take(32), rRecvB = r.take(32)
  const proofLen = r.u16()
  if (!assetA || !assetB || shareAmount === null || deltaA === null || deltaB === null ||
      !recvACSecp || !recvACBjj || !recvAXcurveSigma || !recvBCSecp || !recvBCBjj ||
      !recvBXcurveSigma || !kernelSigLp || !rRecvA || !rRecvB || proofLen === null || proofLen === 0) return null
  if (!isCompressedSecp(recvACSecp) || !isCompressedSecp(recvBCSecp)) return null
  const proof = r.take(proofLen)
  if (!proof || !r.done()) return null
  return { assetA, assetB, shareAmount, deltaA, deltaB, recvACSecp, recvACBjj, recvAXcurveSigma,
    recvBCSecp, recvBCBjj, recvBXcurveSigma, kernelSigLp, rRecvA, rRecvB, proof }
}

function signedU64Wire(r: WireReader): bigint | null {
  const sign = r.u8(), magnitude = r.u64()
  if (sign === null || magnitude === null || (sign !== 0 && sign !== 1)) return null
  return sign === 0 ? magnitude : -magnitude
}

export interface SwapBatchIntentWire {
  direction: 0 | 1
  traderPubkey: Uint8Array
  cInSecp: Uint8Array
  cInBjj: Uint8Array
  inXcurveSigma: Uint8Array
  minOut: bigint
  tipAmount: bigint
  expiryHeight: number
  intentSig: Uint8Array
}

export interface SwapBatchReceiptWire {
  cOutSecp: Uint8Array
  cOutBjj: Uint8Array
  outXcurveSigma: Uint8Array
  rangeProof: Uint8Array
}

export interface SwapBatchArbiterWire {
  expectedHeight: number
  qualifyingSetHash: Uint8Array
  thresholdM: number
  signerIndices: number[]
  sigs: Uint8Array
}

export interface SwapBatchWire {
  assetA: Uint8Array
  assetB: Uint8Array
  nIntents: number
  deltaANetSigned: bigint
  deltaBNetSigned: bigint
  rNetA: Uint8Array
  rNetB: Uint8Array
  feeBpsAtSettle: number
  tipAAmount: bigint
  tipBAmount: bigint
  tipACSecp: Uint8Array
  tipBCSecp: Uint8Array
  rTipA: Uint8Array
  rTipB: Uint8Array
  arbiterBlock: SwapBatchArbiterWire | null
  intents: SwapBatchIntentWire[]
  receipts: SwapBatchReceiptWire[]
  proof: Uint8Array
  settlerMetaUri: string
}

function decodeSwapBatchShape(payload: Uint8Array, hasArbiter: boolean): SwapBatchWire | null {
  const r = new WireReader(payload)
  if (r.u8() !== 0x2f) return null
  const assetA = r.take(32), assetB = r.take(32), nIntents = r.u8()
  if (!assetA || !assetB || nIntents === null || nIntents < 1 || nIntents > SWAP_BATCH_N_MAX) return null
  const deltaANetSigned = signedU64Wire(r), deltaBNetSigned = signedU64Wire(r)
  const rNetA = r.take(32), rNetB = r.take(32), feeBpsAtSettle = r.u16()
  const tipAAmount = r.u64(), tipBAmount = r.u64()
  const tipACSecp = r.take(33), tipBCSecp = r.take(33), rTipA = r.take(32), rTipB = r.take(32)
  if (deltaANetSigned === null || deltaBNetSigned === null || !rNetA || !rNetB ||
      feeBpsAtSettle === null || feeBpsAtSettle > AMM_FEE_BPS_MAX || tipAAmount === null ||
      tipBAmount === null || !tipACSecp || !tipBCSecp || !rTipA || !rTipB) return null

  let arbiterBlock: SwapBatchArbiterWire | null = null
  if (hasArbiter) {
    const expectedHeight = r.u32(), qualifyingSetHash = r.take(32), thresholdM = r.u8()
    if (expectedHeight === null || !qualifyingSetHash || thresholdM === null || thresholdM < 1 || thresholdM > 16) return null
    const signerIndices: number[] = []
    for (let i = 0; i < thresholdM; i++) {
      const index = r.u8()
      if (index === null || index > 15 || (i > 0 && index <= signerIndices[i - 1]!)) return null
      signerIndices.push(index)
    }
    const sigs = r.take(64 * thresholdM)
    if (!sigs) return null
    arbiterBlock = { expectedHeight, qualifyingSetHash, thresholdM, signerIndices, sigs }
  }

  const intents: SwapBatchIntentWire[] = []
  for (let i = 0; i < nIntents; i++) {
    const direction = r.u8(), traderPubkey = r.take(33), cInSecp = r.take(33), cInBjj = r.take(32)
    const inXcurveSigma = r.take(XCURVE_PROOF_LEN_AMM), minOut = r.u64(), tipAmount = r.u64()
    const expiryHeight = r.u32(), intentSig = r.take(64)
    if (direction === null || (direction !== 0 && direction !== 1) || !traderPubkey || !cInSecp ||
        !cInBjj || !inXcurveSigma || minOut === null || tipAmount === null || expiryHeight === null || !intentSig) return null
    if (!isCompressedSecp(traderPubkey) || !isCompressedSecp(cInSecp)) return null
    intents.push({ direction, traderPubkey, cInSecp, cInBjj, inXcurveSigma, minOut, tipAmount, expiryHeight, intentSig })
  }
  const receipts: SwapBatchReceiptWire[] = []
  for (let i = 0; i < nIntents; i++) {
    const cOutSecp = r.take(33), cOutBjj = r.take(32), outXcurveSigma = r.take(XCURVE_PROOF_LEN_AMM)
    const rangeProofLen = r.u16()
    if (!cOutSecp || !cOutBjj || !outXcurveSigma || rangeProofLen === null || !isCompressedSecp(cOutSecp)) return null
    const rangeProof = r.take(rangeProofLen)
    if (!rangeProof) return null
    receipts.push({ cOutSecp, cOutBjj, outXcurveSigma, rangeProof })
  }
  const proofLen = r.u16()
  if (proofLen === null) return null
  const proof = r.take(proofLen), settlerLen = r.u8()
  if (!proof || settlerLen === null) return null
  const settlerMetaUriBytes = r.take(settlerLen)
  if (!settlerMetaUriBytes || !r.done()) return null
  return { assetA, assetB, nIntents, deltaANetSigned, deltaBNetSigned, rNetA, rNetB,
    feeBpsAtSettle, tipAAmount, tipBAmount, tipACSecp, tipBCSecp, rTipA, rTipB,
    arbiterBlock, intents, receipts, proof, settlerMetaUri: wireText(settlerMetaUriBytes) }
}

/**
 * §3.5 T_SWAP_BATCH; hasArbiter must match pool state (default: non-arbiter layout,
 * matching upstream). No layout auto-detection fallback is performed.
 */
export function decodeSwapBatchWire(payload: Uint8Array, hasArbiter = false): SwapBatchWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 1 || payload[0] !== 0x2f) return null
  return decodeSwapBatchShape(payload, hasArbiter)
}

export interface ProtocolFeeClaimWire {
  poolId: Uint8Array
  claimerPubkey: Uint8Array
  feeBps: number
  claimAmount: bigint
  claimCSecp: Uint8Array
  claimBlinding: Uint8Array
  claimSig: Uint8Array
}

/** §3.5 T_PROTOCOL_FEE_CLAIM fixed 207-byte payload. */
export function decodeProtocolFeeClaimWire(payload: Uint8Array): ProtocolFeeClaimWire | null {
  if (!(payload instanceof Uint8Array) || payload.length !== 207 || payload[0] !== 0x31) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x31) return null
  const poolId = r.take(32), claimerPubkey = r.take(33), feeBps = r.u32(), claimAmount = r.u64()
  const claimCSecp = r.take(33), claimBlinding = r.take(32), claimSig = r.take(64)
  if (!poolId || !claimerPubkey || feeBps === null || claimAmount === null ||
      !claimCSecp || !claimBlinding || !claimSig || !r.done()) return null
  if (!isCompressedSecp(claimerPubkey) || !isCompressedSecp(claimCSecp)) return null
  return { poolId, claimerPubkey, feeBps, claimAmount, claimCSecp, claimBlinding, claimSig }
}

export interface SwapVarWire {
  poolId: Uint8Array
  direction: 0 | 1
  reserveAPre: bigint
  reserveBPre: bigint
  deltaIn: bigint
  deltaInMin: bigint
  deltaInMax: bigint
  deltaOut: bigint
  minOut: bigint
  tipAmount: bigint
  tipAsset: 0 | 1
  expiryHeight: number
  traderPubkey: Uint8Array
  cInSecp: Uint8Array
  cChangeOrSentinel: Uint8Array
  cReceiptSecp: Uint8Array
  rReceipt: Uint8Array
  rangeProof: Uint8Array
  kernelSig: Uint8Array
  intentSig: Uint8Array
}

/** §3.5 T_SWAP_VAR variable-in-size swap envelope. */
export function decodeSwapVarWire(payload: Uint8Array): SwapVarWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 297 || payload[0] !== 0x32) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x32) return null
  const poolId = r.take(32), direction = r.u8()
  const reserveAPre = r.u64(), reserveBPre = r.u64(), deltaIn = r.u64(), deltaInMin = r.u64()
  const deltaInMax = r.u64(), deltaOut = r.u64(), minOut = r.u64(), tipAmount = r.u64()
  const tipAsset = r.u8(), expiryHeight = r.u32()
  const traderPubkey = r.take(33), cInSecp = r.take(33), cChangeOrSentinel = r.take(33)
  const cReceiptSecp = r.take(33), rReceipt = r.take(32), rangeProofLen = r.u16()
  if (!poolId || direction === null || (direction !== 0 && direction !== 1) || reserveAPre === null ||
      reserveBPre === null || deltaIn === null || deltaInMin === null || deltaInMax === null ||
      deltaOut === null || minOut === null || tipAmount === null || tipAsset === null ||
      (tipAsset !== 0 && tipAsset !== 1) || expiryHeight === null || !traderPubkey || !cInSecp ||
      !cChangeOrSentinel || !cReceiptSecp || !rReceipt || rangeProofLen === null || rangeProofLen === 0) return null
  if (!isCompressedSecp(traderPubkey) || !isCompressedSecp(cInSecp) || !isCompressedSecp(cReceiptSecp)) return null
  if (!isZeroBytes(cChangeOrSentinel) && !isCompressedSecp(cChangeOrSentinel)) return null
  const rangeProof = r.take(rangeProofLen), kernelSig = r.take(64), intentSig = r.take(64)
  if (!rangeProof || !kernelSig || !intentSig || !r.done()) return null
  return { poolId, direction, reserveAPre, reserveBPre, deltaIn, deltaInMin, deltaInMax,
    deltaOut, minOut, tipAmount, tipAsset, expiryHeight, traderPubkey, cInSecp,
    cChangeOrSentinel, cReceiptSecp, rReceipt, rangeProof, kernelSig, intentSig }
}

export interface SwapRouteHopWire {
  poolId: Uint8Array
  direction: 0 | 1
  feeBps: number
  reserveAPre: bigint
  reserveBPre: bigint
  deltaANetMag: bigint
  deltaBNetMag: bigint
}

export interface SwapRouteWire {
  nHops: number
  traderInputAssetId: Uint8Array
  traderOutputAssetId: Uint8Array
  minOut: bigint
  expiryHeight: number
  traderPubkey: Uint8Array
  hops: SwapRouteHopWire[]
  traderInputTxidBE: Uint8Array
  traderInputVout: number
  cInSecp: Uint8Array
  cReceiptSecp: Uint8Array
  rReceipt: Uint8Array
  rangeProof: Uint8Array
  kernelSig: Uint8Array
  intentSig: Uint8Array
}

/** §3.5 T_SWAP_ROUTE: 2–4 hops of 67-byte pool snapshots plus receipt/kernel tail. */
export function decodeSwapRouteWire(payload: Uint8Array): SwapRouteWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 434 || payload[0] !== 0x33) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x33) return null
  const nHops = r.u8(), traderInputAssetId = r.take(32), traderOutputAssetId = r.take(32)
  const minOut = r.u64(), expiryHeight = r.u32(), traderPubkey = r.take(33)
  if (nHops === null || nHops < 2 || nHops > SWAP_ROUTE_N_HOPS_MAX || !traderInputAssetId ||
      !traderOutputAssetId || equalBytes(traderInputAssetId, traderOutputAssetId) ||
      minOut === null || expiryHeight === null || !traderPubkey || !isCompressedSecp(traderPubkey)) return null
  const hops: SwapRouteHopWire[] = []
  for (let i = 0; i < nHops; i++) {
    const poolId = r.take(32), direction = r.u8(), feeBps = r.u16()
    const reserveAPre = r.u64(), reserveBPre = r.u64(), deltaANetMag = r.u64(), deltaBNetMag = r.u64()
    if (!poolId || direction === null || (direction !== 0 && direction !== 1) || feeBps === null ||
        feeBps > AMM_FEE_BPS_MAX || reserveAPre === null || reserveBPre === null ||
        deltaANetMag === null || deltaBNetMag === null) return null
    hops.push({ poolId, direction, feeBps, reserveAPre, reserveBPre, deltaANetMag, deltaBNetMag })
  }
  const traderInputTxidBE = r.take(32), traderInputVout = r.u32()
  const cInSecp = r.take(33), cReceiptSecp = r.take(33), rReceipt = r.take(32), rangeProofLen = r.u16()
  if (!traderInputTxidBE || traderInputVout === null || !cInSecp || !cReceiptSecp || !rReceipt ||
      rangeProofLen === null || rangeProofLen === 0) return null
  if (!isCompressedSecp(cInSecp) || !isCompressedSecp(cReceiptSecp)) return null
  const rangeProof = r.take(rangeProofLen), kernelSig = r.take(64), intentSig = r.take(64)
  if (!rangeProof || !kernelSig || !intentSig || !r.done()) return null
  return { nHops, traderInputAssetId, traderOutputAssetId, minOut, expiryHeight, traderPubkey,
    hops, traderInputTxidBE, traderInputVout, cInSecp, cReceiptSecp, rReceipt,
    rangeProof, kernelSig, intentSig }
}

export interface FarmInitWire {
  poolId: Uint8Array
  farmNonce: Uint8Array
  launcherPubkey: Uint8Array
  rewardAssetId: Uint8Array
  rewardTotal: bigint
  rewardPerBlock: bigint
  startHeight: number
  endHeight: number
  cChangeOrSentinel: Uint8Array
  rangeProof: Uint8Array
  kernelSig: Uint8Array
  launcherSig: Uint8Array
  refundExpiry: number
  refundDestXonly: Uint8Array
  refundBlinding: Uint8Array
}

/** §3.5 T_FARM_INIT launcher-funded virtual treasury envelope. */
export function decodeFarmInitWire(payload: Uint8Array): FarmInitWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 385 || payload[0] !== 0x34) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x34) return null
  const poolId = r.take(32), farmNonce = r.take(32), launcherPubkey = r.take(33), rewardAssetId = r.take(32)
  const rewardTotal = r.u64(), rewardPerBlock = r.u64(), startHeight = r.u32(), endHeight = r.u32()
  const cChangeOrSentinel = r.take(33), rangeProofLen = r.u16()
  if (!poolId || !farmNonce || !launcherPubkey || !rewardAssetId || rewardTotal === null ||
      rewardPerBlock === null || startHeight === null || endHeight === null ||
      !cChangeOrSentinel || rangeProofLen === null) return null
  if (!isCompressedSecp(launcherPubkey)) return null
  if (!isZeroBytes(cChangeOrSentinel) && !isCompressedSecp(cChangeOrSentinel)) return null
  const rangeProof = r.take(rangeProofLen), kernelSig = r.take(64), launcherSig = r.take(64)
  const refundExpiry = r.u32(), refundDestXonly = r.take(32), refundBlinding = r.take(32)
  if (!rangeProof || !kernelSig || !launcherSig || refundExpiry === null ||
      !refundDestXonly || !refundBlinding || !r.done()) return null
  return { poolId, farmNonce, launcherPubkey, rewardAssetId, rewardTotal, rewardPerBlock,
    startHeight, endHeight, cChangeOrSentinel, rangeProof, kernelSig, launcherSig,
    refundExpiry, refundDestXonly, refundBlinding }
}

export interface LpBondWire {
  farmId: Uint8Array
  bonderPubkey: Uint8Array
  bondAmount: bigint
  entryAccPerShare: bigint
  bondViewHeight: number
  ownerCommit: Uint8Array
  receiptNonce: Uint8Array
  cChangeOrSentinel: Uint8Array
  rangeProof: Uint8Array
  kernelSig: Uint8Array
  bonderSig: Uint8Array
  refundExpiry: number
  refundDestXonly: Uint8Array
  refundBlinding: Uint8Array
}

/** §3.5 T_LP_BOND share-lock envelope and bonder-refund tail. */
export function decodeLpBondWire(payload: Uint8Array): LpBondWire | null {
  if (!(payload instanceof Uint8Array) || payload.length < 389 || payload[0] !== 0x35) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x35) return null
  const farmId = r.take(32), bonderPubkey = r.take(33), bondAmount = r.u64(), entryAccPerShare = r.u128()
  const bondViewHeight = r.u32(), ownerCommit = r.take(32), receiptNonce = r.take(32), cChangeOrSentinel = r.take(33)
  const rangeProofLen = r.u16()
  if (!farmId || !bonderPubkey || bondAmount === null || entryAccPerShare === null ||
      bondViewHeight === null || !ownerCommit || !receiptNonce || !cChangeOrSentinel ||
      rangeProofLen === null) return null
  if (!isCompressedSecp(bonderPubkey)) return null
  if (!isZeroBytes(cChangeOrSentinel) && !isCompressedSecp(cChangeOrSentinel)) return null
  const rangeProof = r.take(rangeProofLen), kernelSig = r.take(64), bonderSig = r.take(64)
  const refundExpiry = r.u32(), refundDestXonly = r.take(32), refundBlinding = r.take(32)
  if (!rangeProof || !kernelSig || !bonderSig || refundExpiry === null ||
      !refundDestXonly || !refundBlinding || !r.done()) return null
  return { farmId, bonderPubkey, bondAmount, entryAccPerShare, bondViewHeight, ownerCommit,
    receiptNonce, cChangeOrSentinel, rangeProof, kernelSig, bonderSig,
    refundExpiry, refundDestXonly, refundBlinding }
}

export interface LpHarvestWire {
  farmId: Uint8Array
  bondId: Uint8Array
  harvesterPubkey: Uint8Array
  exitAccPerShare: bigint
  exitViewHeight: number
  rewardAmount: bigint
  rewardR: Uint8Array
  ownerCommit: Uint8Array
  oldNonce: Uint8Array
  newNonce: Uint8Array
  shares: bigint
  rpsEntry: bigint
  harvesterSig: Uint8Array
}

/** §3.5 T_LP_HARVEST fixed 346-byte receipt/reward envelope. */
export function decodeLpHarvestWire(payload: Uint8Array): LpHarvestWire | null {
  if (!(payload instanceof Uint8Array) || payload.length !== 346 || payload[0] !== 0x3b) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x3b) return null
  const farmId = r.take(32), bondId = r.take(36), harvesterPubkey = r.take(33), exitAccPerShare = r.u128()
  const exitViewHeight = r.u32(), rewardAmount = r.u64(), rewardR = r.take(32), ownerCommit = r.take(32)
  const oldNonce = r.take(32), newNonce = r.take(32), shares = r.u64(), rpsEntry = r.u128(), harvesterSig = r.take(64)
  if (!farmId || !bondId || !harvesterPubkey || exitAccPerShare === null || exitViewHeight === null ||
      rewardAmount === null || !rewardR || !ownerCommit || !oldNonce || !newNonce || shares === null ||
      rpsEntry === null || !harvesterSig || !r.done()) return null
  if (!isCompressedSecp(harvesterPubkey)) return null
  return { farmId, bondId, harvesterPubkey, exitAccPerShare, exitViewHeight, rewardAmount,
    rewardR, ownerCommit, oldNonce, newNonce, shares, rpsEntry, harvesterSig }
}

export interface FarmRefundWire {
  farmId: Uint8Array
  launcherPubkey: Uint8Array
  refundAmount: bigint
  refundViewHeight: number
  refundR: Uint8Array
  launcherSig: Uint8Array
}

/** §3.5 T_FARM_REFUND fixed 174-byte treasury-refund envelope. */
export function decodeFarmRefundWire(payload: Uint8Array): FarmRefundWire | null {
  if (!(payload instanceof Uint8Array) || payload.length !== 174 || payload[0] !== 0x3e) return null
  const r = new WireReader(payload)
  if (r.u8() !== 0x3e) return null
  const farmId = r.take(32), launcherPubkey = r.take(33), refundAmount = r.u64()
  const refundViewHeight = r.u32(), refundR = r.take(32), launcherSig = r.take(64)
  if (!farmId || !launcherPubkey || refundAmount === null || refundViewHeight === null ||
      !refundR || !launcherSig || !r.done()) return null
  if (!isCompressedSecp(launcherPubkey)) return null
  return { farmId, launcherPubkey, refundAmount, refundViewHeight, refundR, launcherSig }
}

// ── Legacy / Farm Operations (0x2B Drop/Reclaim, 0x2C Dclaim, 0x36 LP_UNBOND) ─

export type DropPayload =
  | {
      kind: 'drop'; assetId: Uint8Array; capAmount: bigint; perClaim: bigint;
      merkleRoot: Uint8Array; expiryHeight: number; ticker: string | null;
      decimals: number; assetInputCount: number; kernelSig: Uint8Array
    }
  | {
      kind: 'reclaim'; assetId: Uint8Array; capAmount: bigint;
      reclaimDropId: Uint8Array; reclaimSig: Uint8Array; capBlinding: Uint8Array
    }

/** Upstream §3.8 legacy T_DROP payloads; neither shape establishes claim validity. */
export function decodeDrop(payload: Uint8Array): DropPayload | null {
  if (payload[0] !== 0x2b || payload.length < 152 || payload.length === 161) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const capAmount = view.getBigUint64(33, true)
  const perClaim = view.getBigUint64(41, true)
  if (capAmount === 0n) return null
  const assetId = payload.slice(1, 33)
  if (perClaim === 0n) {
    if (payload.length !== 177 || !payload.subarray(145, 177).some(byte => byte !== 0)) return null
    return {
      kind: 'reclaim', assetId, capAmount,
      reclaimDropId: payload.slice(49, 81),
      reclaimSig: payload.slice(81, 145),
      capBlinding: payload.slice(145, 177),
    }
  }
  if (capAmount % perClaim !== 0n) return null
  const tickerLength = payload[85]
  if (tickerLength > 16 || payload.length !== 152 + tickerLength) return null
  let ticker: string | null = null
  if (tickerLength) {
    try { ticker = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(payload.subarray(86, 86 + tickerLength)) }
    catch { return null }
  }
  const decimals = payload[86 + tickerLength]
  const assetInputCount = payload[87 + tickerLength]
  if (decimals > 8 || assetInputCount < 1 || assetInputCount > 16) return null
  return {
    kind: 'drop', assetId, capAmount, perClaim,
    merkleRoot: payload.slice(49, 81),
    expiryHeight: view.getUint32(81, true),
    ticker, decimals, assetInputCount,
    kernelSig: payload.slice(88 + tickerLength),
  }
}

export interface ClaimWitness {
  recipientPub: Uint8Array
  leafIndex: number
  ethAddress: Uint8Array
  ethSig: Uint8Array
  proofPath: Uint8Array[]
}

export interface DclaimPayload {
  assetId: Uint8Array
  dropRevealTxid: Uint8Array
  commitment: Uint8Array
  amount: bigint
  blinding: Uint8Array
  witness: ClaimWitness | null
}

/** Upstream legacy T_DCLAIM wire shape; Merkle signatures and claim state are not verified. */
export function decodeDclaim(payload: Uint8Array): DclaimPayload | null {
  if (payload[0] !== 0x2c || payload.length < 140) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const amount = view.getBigUint64(98, true)
  if (amount === 0n || !payload.subarray(106, 138).some(byte => byte !== 0)) return null
  const witnessLength = view.getUint16(138, true)
  if (payload.length !== 140 + witnessLength) return null
  let witness: ClaimWitness | null = null
  if (witnessLength) {
    const w = payload.subarray(140)
    if (w.length < 123 || (w[0] !== 2 && w[0] !== 3)) return null
    const proofLength = w[122]
    if (proofLength > 32 || w.length !== 123 + 32 * proofLength) return null
    const proofPath: Uint8Array[] = []
    for (let i = 0; i < proofLength; i++) proofPath.push(w.slice(123 + 32 * i, 155 + 32 * i))
    witness = {
      recipientPub: w.slice(0, 33),
      leafIndex: new DataView(w.buffer, w.byteOffset + 33, 4).getUint32(0, true),
      ethAddress: w.slice(37, 57),
      ethSig: w.slice(57, 122),
      proofPath,
    }
  }
  return {
    assetId: payload.slice(1, 33),
    dropRevealTxid: payload.slice(33, 65),
    commitment: payload.slice(65, 98),
    amount,
    blinding: payload.slice(106, 138),
    witness,
  }
}

export interface LpUnbondPayload {
  farmId: Uint8Array
  ownerCommit: Uint8Array
  receiptNonce: Uint8Array
  shares: bigint
  rpsEntry: bigint
  lpReturnBlinding: Uint8Array
  unbonderSig: Uint8Array
}

/** §3.5 farm receipt unbond wire fields; owner signature and receipt state remain unverified. */
export function decodeLpUnbond(payload: Uint8Array): LpUnbondPayload | null {
  if (payload.length !== 217 || payload[0] !== 0x36) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  return {
    farmId: payload.slice(1, 33),
    ownerCommit: payload.slice(33, 65),
    receiptNonce: payload.slice(65, 97),
    shares: view.getBigUint64(97, true),
    rpsEntry: view.getBigUint64(105, true) | (view.getBigUint64(113, true) << 64n),
    lpReturnBlinding: payload.slice(121, 153),
    unbonderSig: payload.slice(153, 217),
  }
}

// ============================================================================
// Bridge & Cross-Chain Wire Decoders (0x2B, 0x65–0x69)
// ============================================================================

export interface BridgeBurn {
  asset: Uint8Array
  poolRootUnused: Uint8Array
  nullifier: Uint8Array
  destCommitment: Uint8Array
  targetChainBinding: Uint8Array
}

/** SPEC §3.7: 0x2B is a bridge burn only for the exact 161-byte bound layout. */
export function decodeBridgeBurn(bytes: Uint8Array): BridgeBurn | null {
  if (bytes.length !== 161 || bytes[0] !== 0x2b) return null
  return {
    asset: bytes.slice(1, 33),
    poolRootUnused: bytes.slice(33, 65),
    nullifier: bytes.slice(65, 97),
    destCommitment: bytes.slice(97, 129),
    targetChainBinding: bytes.slice(129, 161),
  }
}

export interface CrossoutMint {
  asset: Uint8Array
  claimId: Uint8Array
  cx: Uint8Array
  cy: Uint8Array
  owner: Uint8Array
}

export interface CbtcLock {
  asset: Uint8Array
  lockVout: number
  cx: Uint8Array
  cy: Uint8Array
  reservedSigRx: Uint8Array
  reservedSigRy: Uint8Array
  reservedSigZ: Uint8Array
}

export interface CbtcRedeem {
  lockTxid: Uint8Array
  lockVout: number
  valueSats: bigint
  kernelSig: Uint8Array
}

export interface BtcCall {
  executor: Uint8Array
  target: Uint8Array
  calldataHash: Uint8Array
  callerPubkey: Uint8Array
  callNonce: Uint8Array
  sig: Uint8Array
}

export interface EthCall {
  messageId: Uint8Array
  namespace: Uint8Array
  sender: Uint8Array
  destinationChain: number
  payloadHash: Uint8Array
  payload: Uint8Array
}

function bridgeView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** SPEC §3.7 / cxfer-core: 0x65 ‖ asset ‖ claim_id ‖ Cx ‖ Cy ‖ owner (all 32 bytes). */
export function decodeCrossoutMint(bytes: Uint8Array): CrossoutMint | null {
  if (bytes.length !== 161 || bytes[0] !== 0x65) return null
  return { asset: bytes.slice(1, 33), claimId: bytes.slice(33, 65), cx: bytes.slice(65, 97),
    cy: bytes.slice(97, 129), owner: bytes.slice(129, 161) }
}

/** cxfer-core: 0x66 ‖ asset(32) ‖ vout(4 LE) ‖ Cx(32) ‖ Cy(32) ‖ reserved(96). */
export function decodeCbtcLock(bytes: Uint8Array): CbtcLock | null {
  if (bytes.length !== 197 || bytes[0] !== 0x66) return null
  return { asset: bytes.slice(1, 33), lockVout: bridgeView(bytes).getUint32(33, true),
    cx: bytes.slice(37, 69), cy: bytes.slice(69, 101),
    reservedSigRx: bytes.slice(101, 133), reservedSigRy: bytes.slice(133, 165),
    reservedSigZ: bytes.slice(165, 197) }
}

/** cxfer-core: 0x67 ‖ lock_txid(32) ‖ vout(4 LE) ‖ sats(8 LE) ‖ kernel_sig(64). */
export function decodeCbtcRedeem(bytes: Uint8Array): CbtcRedeem | null {
  if (bytes.length !== 109 || bytes[0] !== 0x67) return null
  return { lockTxid: bytes.slice(1, 33), lockVout: bridgeView(bytes).getUint32(33, true),
    valueSats: bridgeView(bytes).getBigUint64(37, true), kernelSig: bytes.slice(45, 109) }
}

/** cxfer-core: 0x68 ‖ executor(20) ‖ target(20) ‖ calldata_hash(32) ‖ caller(32) ‖ nonce(32) ‖ sig(64). */
export function decodeBtcCall(bytes: Uint8Array): BtcCall | null {
  if (bytes.length !== 201 || bytes[0] !== 0x68) return null
  return { executor: bytes.slice(1, 21), target: bytes.slice(21, 41),
    calldataHash: bytes.slice(41, 73), callerPubkey: bytes.slice(73, 105),
    callNonce: bytes.slice(105, 137), sig: bytes.slice(137, 201) }
}

/** cxfer-core: 0x69 ‖ msg_id(32) ‖ ns(32) ‖ sender(20) ‖ dest(2 BE) ‖ hash(32) ‖ len(2 LE) ‖ payload. */
export function decodeEthCall(bytes: Uint8Array): EthCall | null {
  if (bytes.length < 121 || bytes[0] !== 0x69) return null
  const length = bridgeView(bytes).getUint16(119, true)
  // Upstream EthCallOutbox limits payload size; do not accept an unbounded message.
  if (bytes.length !== 121 + length || length > 1024) return null
  return {
    messageId: bytes.slice(1, 33),
    namespace: bytes.slice(33, 65),
    sender: bytes.slice(65, 85),
    destinationChain: bridgeView(bytes).getUint16(85, false),
    payloadHash: bytes.slice(87, 119),
    payload: bytes.slice(121),
  }
}
// ============================================================================
// Wire-Only Bitcoin Shielded Pool Decoders (0x6C, 0x6D, 0x6E)
// ============================================================================

export interface PoolOutput {
  leaf: Uint8Array
  pkEph: Uint8Array
  ctNote: Uint8Array
}

export interface PoolBoundary {
  cSecp: Uint8Array
  cBjj: Uint8Array
  sigma: Uint8Array
  bpp: Uint8Array
}

export interface PoolShield {
  kind: 'shield'
  asset: Uint8Array
  nIn: number
  outputs: PoolOutput[]
  boundary: PoolBoundary
  body: Uint8Array
  kernelSig: Uint8Array
  proof: Uint8Array
}

export interface PoolSpend {
  kind: 'spend'
  asset: Uint8Array
  hAnchor: number
  bind: Uint8Array
  nullifiers: Uint8Array[]
  outputs: PoolOutput[]
  exit: { exitVout: number; destSpkHash: Uint8Array; boundary: PoolBoundary } | null
  want: { vout: number; value: bigint; spkHash: Uint8Array } | null
  body: Uint8Array
  proof: Uint8Array
}

export interface PoolAggregate {
  kind: 'aggregate'
  wrap: 1 | 2
  n: number
  proof: Uint8Array
}

const MAX_PROOF = 4096
/** BN254 Fr (Poseidon field) used by the Bitcoin-native shielded pool. */
const POOL_FIELD_P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n

class PoolReader {
  offset = 0
  constructor(readonly bytes: Uint8Array) {}
  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new Error('Truncated Bitcoin pool payload')
    const value = this.bytes.slice(this.offset, this.offset + length)
    this.offset += length
    return value
  }
  u8(): number { return this.take(1)[0]! }
  u16(): number { const b = this.take(2); return b[0]! | (b[1]! << 8) }
  u32(): number { const b = this.take(4); return (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0 }
  u64(): bigint {
    const b = this.take(8)
    let value = 0n
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(b[i]!)
    return value
  }
  proof(min = 0): Uint8Array {
    const length = this.u16()
    if (length < min || length > MAX_PROOF || this.bytes.length - this.offset !== length)
      throw new Error('Invalid Bitcoin pool proof length')
    return this.take(length)
  }
}

function poolCount(value: number, min: number, max: number): number {
  if (value < min || value > max) throw new Error('Invalid Bitcoin pool count or flag')
  return value
}

function poolBigInt(bytes: Uint8Array): bigint {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

function poolFieldElement(bytes: Uint8Array): boolean {
  const value = poolBigInt(bytes)
  return value !== 0n && value < POOL_FIELD_P
}

function poolCompressedPoint(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03) || !isCompressedSecp(bytes)) {
    throw new Error('Invalid Bitcoin pool compressed point')
  }
  return bytes
}

function poolOutputs(r: PoolReader, n: number): PoolOutput[] {
  return Array.from({ length: n }, () => {
    const leaf = r.take(32)
    if (!poolFieldElement(leaf)) throw new Error('Invalid Bitcoin pool output leaf')
    const pkEph = poolCompressedPoint(r.take(33))
    const ctNote = r.take(24)
    return { leaf, pkEph, ctNote }
  })
}

function poolBoundary(r: PoolReader): PoolBoundary {
  return {
    cSecp: poolCompressedPoint(r.take(33)),
    cBjj: r.take(32),
    sigma: r.take(169),
    bpp: r.take(591),
  }
}

/** Decode the bytes starting at opcode 0x6C; throws on malformed wire structure. */
export function decodeBtcShield(bytes: Uint8Array): PoolShield {
  const r = new PoolReader(bytes)
  if (r.u8() !== 0x6c) throw new Error('Expected T_BTC_SHIELD')
  const asset = r.take(32)
  const nIn = poolCount(r.u8(), 1, 8)
  const out = poolOutputs(r, poolCount(r.u8(), 1, 3))
  const bd = poolBoundary(r)
  const body = bytes.slice(0, r.offset)
  const kernelSig = r.take(64)
  const proof = r.proof()
  return { kind: 'shield', asset, nIn, outputs: out, boundary: bd, body, kernelSig, proof }
}

/** Decode the bytes starting at opcode 0x6D; throws on malformed wire structure. */
export function decodeBtcSpend(bytes: Uint8Array): PoolSpend {
  const r = new PoolReader(bytes)
  if (r.u8() !== 0x6d) throw new Error('Expected T_BTC_SPEND')
  const asset = r.take(32)
  const hAnchor = r.u32()
  const bind = r.take(36)
  const nullifiers = Array.from({ length: poolCount(r.u8(), 1, 2) }, () => {
    const nf = r.take(32)
    if (!poolFieldElement(nf)) throw new Error('Invalid Bitcoin pool nullifier')
    return nf
  })
  const out = poolOutputs(r, poolCount(r.u8(), 0, 3))
  const hasExit = poolCount(r.u8(), 0, 1)
  const exit = hasExit ? { exitVout: r.u32(), destSpkHash: r.take(32), boundary: poolBoundary(r) } : null
  const hasWant = poolCount(r.u8(), 0, 1)
  const want = hasWant ? { vout: r.u32(), value: r.u64(), spkHash: r.take(32) } : null
  if (!out.length && !exit) throw new Error('Spend requires output or exit')
  const body = bytes.slice(0, r.offset)
  const proof = r.proof()
  return { kind: 'spend', asset, hAnchor, bind, nullifiers, outputs: out, exit, want, body, proof }
}

/** Worker-defined 0x6E aggregate wrapper; does not validate covered spends. */
export function decodeBtcAggregate(bytes: Uint8Array): PoolAggregate {
  const r = new PoolReader(bytes)
  if (r.u8() !== 0x6e) throw new Error('Expected T_BTC_AGG')
  const wrap = r.u8()
  if (wrap !== 1 && wrap !== 2) throw new Error('Invalid aggregate wrap')
  const n = poolCount(r.u8(), 1, 255)
  const proof = r.proof(1)
  return { kind: 'aggregate', wrap, n, proof }
}

// ============================================================================
// Asset Wire Decoders (CETCH / T_PETCH)
// ============================================================================

/**
 * Derive asset_id from etch txid per SPEC §3.3:
 * asset_id = SHA256(reveal_txid_BE || reveal_vout_LE).
 * CETCH and T_PETCH both use vout = 0.
 */
export function deriveAssetId(txidHex: string, vout = 0): Uint8Array {
  const txidBE = reverseBytes(hexToBytes(txidHex))
  const voutLE = new Uint8Array(4)
  new DataView(voutLE.buffer).setUint32(0, vout, true)
  return sha256(concatBytes(txidBE, voutLE))
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

function decodeMetadata(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes)
  } catch {
    return null
  }
}

export interface CetchWirePayload {
  ticker: string
  decimals: number
  commitment: Uint8Array
  amountCt: Uint8Array
  rangeproof: Uint8Array
  mintAuthority: Uint8Array
  imageUri: string
}

/** SPEC §3.4 structural CETCH decoder; not a commitment/rangeproof verifier. */
export function decodeCetch(payload: Uint8Array): CetchWirePayload | null {
  if (payload[0] !== 0x21) return null
  if (payload.length < 1 + 1 + 1 + 33 + 8 + 2 + 32) return null
  let offset = 1

  const tickerLen = payload[offset++]
  if (tickerLen < 1 || tickerLen > 16 || offset + tickerLen > payload.length) return null
  const ticker = decodeMetadata(payload.slice(offset, offset + tickerLen))
  if (ticker === null) return null
  offset += tickerLen

  if (offset + 1 > payload.length) return null
  const decimals = payload[offset++]
  if (decimals > 8) return null

  if (offset + 33 > payload.length) return null
  const commitment = payload.slice(offset, offset + 33)
  offset += 33

  if (offset + 8 > payload.length) return null
  const amountCt = payload.slice(offset, offset + 8)
  offset += 8

  if (offset + 2 > payload.length) return null
  const rpLen = payload[offset] | (payload[offset + 1] << 8)
  offset += 2
  if (offset + rpLen + 32 + 2 > payload.length) return null
  const rangeproof = payload.slice(offset, offset + rpLen)
  offset += rpLen

  if (offset + 32 > payload.length) return null
  const mintAuthority = payload.slice(offset, offset + 32)
  offset += 32

  if (offset + 2 > payload.length) return null
  const imgLen = payload[offset] | (payload[offset + 1] << 8)
  offset += 2
  if (imgLen > 256 || offset + imgLen !== payload.length) return null
  const imageUri = decodeMetadata(payload.slice(offset))
  if (imageUri === null) return null

  return { ticker, decimals, commitment, amountCt, rangeproof, mintAuthority, imageUri }
}

/** Parse a CETCH payload into an archival Asset record. */
export function parseCetchPayload(
  txid: string,
  payload: Uint8Array,
  blockHeight: number,
  time: number
): Asset | null {
  const decoded = decodeCetch(payload)
  if (!decoded) return null
  const { ticker, decimals, commitment, amountCt, mintAuthority, imageUri } = decoded
  const etchTxid = hexToBytes(txid)
  const assetId = deriveAssetId(txid)

  return {
    asset_id: assetId,
    etch_txid: etchTxid,
    ticker,
    decimals,
    commitment,
    mint_authority: mintAuthority,
    image_uri: imageUri,
    block_height: blockHeight,
    time,
    amountCt,
  }
}

/**
 * Opcodes whose payload starts with a single documented asset_id.
 * Multi-asset ops (LP add/remove, swap batch/route) and pool/farm ids are
 * deliberately omitted: returning one field from those layouts would be
 * ambiguous. `0x39` places the asset after a 32-byte target-chain binding.
 */
const ASSET_ID_OFFSET: ReadonlyMap<number, number> = new Map([
  [0x22, 1], [0x23, 1], [0x24, 1], [0x25, 1], [0x26, 1], [0x28, 1],
  [0x29, 1], [0x2a, 1], [0x2b, 1], [0x2c, 1],
  [0x37, 1], [0x39, 33], [0x3c, 1], [0x3d, 1],
  [0x5b, 1], [0x5c, 1], [0x65, 1], [0x66, 1], [0x6c, 1], [0x6d, 1],
])

/** Extract asset_id only when that opcode has a documented single-asset prefix. */
export function extractAssetId(payload: Uint8Array): Uint8Array | null {
  if (!(payload instanceof Uint8Array) || payload.length < 1) return null
  const offset = ASSET_ID_OFFSET.get(payload[0])
  if (offset === undefined || payload.length < offset + 32) return null
  return payload.slice(offset, offset + 32)
}

export interface TPetchWireParams {
  cap_amount: string
  mint_limit: string
  ticker: string
  decimals: number
  mintStartHeight: number
  mintEndHeight: number
  imageUri: string
}

/** Lossless structural decoder; decimal strings preserve the full upstream u64 wire range. */
export function parseTPetchWirePayload(payload: Uint8Array): TPetchWireParams | null {
  if (payload[0] !== 0x27) return null
  if (payload.length < 1 + 1 + 1 + 8 + 8) return null
  let offset = 1
  const tickerLen = payload[offset++]
  if (tickerLen < 1 || tickerLen > 16 || offset + tickerLen + 1 + 8 + 8 > payload.length) return null
  const ticker = decodeMetadata(payload.slice(offset, offset + tickerLen))
  if (ticker === null) return null
  offset += tickerLen
  const decimals = payload[offset++]
  if (decimals > 8) return null
  if (offset + 16 + 4 + 4 > payload.length) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const capAmount = view.getBigUint64(offset, true)
  offset += 8
  const mintLimit = view.getBigUint64(offset, true)
  offset += 8
  if (capAmount <= 0 || mintLimit <= 0) return null
  if (capAmount % mintLimit !== 0n) return null
  const mintStartHeight = view.getUint32(offset, true)
  offset += 4
  const mintEndHeight = view.getUint32(offset, true)
  offset += 4
  if (mintStartHeight !== 0 && mintEndHeight !== 0 && mintEndHeight <= mintStartHeight) return null
  if (offset + 2 > payload.length) return null
  const imgLen = payload[offset] | (payload[offset + 1] << 8)
  offset += 2
  if (imgLen > 256 || offset + imgLen !== payload.length) return null
  const imageUri = decodeMetadata(payload.slice(offset))
  if (imageUri === null) return null
  return { cap_amount: capAmount.toString(), mint_limit: mintLimit.toString(), ticker, decimals, mintStartHeight, mintEndHeight, imageUri }
}

/**
 * One wire-decoded Tacit operation per envelope payload. Structural decoding only:
 * no proof, kernel, signature, ancestry or ordered-state validation is implied.
 */
export type TacitOperation =
  | { readonly kind: 'petch'; readonly value: TPetchWireParams }
  | { readonly kind: 'btc-shield'; readonly value: PoolShield }
  | { readonly kind: 'btc-spend'; readonly value: PoolSpend }
  | { readonly kind: 'btc-aggregate'; readonly value: PoolAggregate }
  | { readonly kind: 'etch'; readonly value: CetchWirePayload }
  | { readonly kind: 'mint'; readonly value: MintPayload }
  | { readonly kind: 'burn'; readonly value: BurnPayload }
  | { readonly kind: 'pmint'; readonly value: PmintPayload }
  | { readonly kind: 'transfer'; readonly value: Transfer }
  | { readonly kind: 'bound-transfer'; readonly value: BoundTransfer }
  | { readonly kind: 'atomic-transfer'; readonly value: AtomicTransferPayload }
  | { readonly kind: 'variable-transfer'; readonly value: Omit<AtomicTransferPayload, 'opcode'> & { readonly opcode: 0x37 | 0x3d } }
  | { readonly kind: 'preauth-bid'; readonly value: PreauthBidPayload }
  | { readonly kind: 'bridge-burn'; readonly value: BridgeBurn }
  | { readonly kind: 'crossout-mint'; readonly value: CrossoutMint }
  | { readonly kind: 'cbtc-lock'; readonly value: CbtcLock }
  | { readonly kind: 'cbtc-redeem'; readonly value: CbtcRedeem }
  | { readonly kind: 'btc-call'; readonly value: BtcCall }
  | { readonly kind: 'eth-call'; readonly value: EthCall }
  | { readonly kind: 'drop'; readonly value: DropPayload }
  | { readonly kind: 'dclaim'; readonly value: DclaimPayload }
  | { readonly kind: 'lp-add'; readonly value: LpAddWire }
  | { readonly kind: 'lp-remove'; readonly value: LpRemoveWire }
  | { readonly kind: 'swap-batch'; readonly value: SwapBatchWire }
  | { readonly kind: 'protocol-fee-claim'; readonly value: ProtocolFeeClaimWire }
  | { readonly kind: 'swap-var'; readonly value: SwapVarWire }
  | { readonly kind: 'swap-route'; readonly value: SwapRouteWire }
  | { readonly kind: 'farm-init'; readonly value: FarmInitWire }
  | { readonly kind: 'lp-bond'; readonly value: LpBondWire }
  | { readonly kind: 'lp-unbond'; readonly value: LpUnbondPayload }
  | { readonly kind: 'lp-harvest'; readonly value: LpHarvestWire }
  | { readonly kind: 'farm-refund'; readonly value: FarmRefundWire }

const ok = <K extends TacitOperation['kind'], V>(kind: K, value: V | null):
  { readonly kind: K; readonly value: V } | null => value === null ? null : { kind, value }

export interface DecodeOperationOptions {
  /** Pool-state-dependent T_SWAP_BATCH layout flag; omitted = upstream default (no arbiter). */
  swapBatchHasArbiter?: boolean
}

/** Dispatch a payload to its opcode-family decoder. Unknown/malformed → null. */
export function decodeTacitOperation(payload: Uint8Array, options: DecodeOperationOptions = {}): TacitOperation | null {
  if (!(payload instanceof Uint8Array) || payload.length < 1) return null
  switch (payload[0]) {
    case 0x27: return ok('petch', parseTPetchWirePayload(payload))
    case 0x6c:
    case 0x6d:
    case 0x6e:
      try {
        if (payload[0] === 0x6c) return ok('btc-shield', decodeBtcShield(payload))
        if (payload[0] === 0x6d) return ok('btc-spend', decodeBtcSpend(payload))
        return ok('btc-aggregate', decodeBtcAggregate(payload))
      } catch {
        return null
      }
    case 0x21: return ok('etch', decodeCetch(payload))
    case 0x24: return ok('mint', decodeMint(payload))
    case 0x25: return ok('burn', decodeBurn(payload))
    case 0x28: return ok('pmint', decodePmint(payload))
    case 0x22:
    case 0x23: return ok('transfer', decodeTransfer(payload))
    case 0x39: return ok('bound-transfer', decodeBoundTransfer(payload))
    case 0x26:
    case 0x3c: return ok('atomic-transfer', decodeAtomicTransfer(payload))
    case 0x37:
    case 0x3d: return ok('variable-transfer', decodeAtomicVariableTransfer(payload))
    case 0x5b:
    case 0x5c: return ok('preauth-bid', decodePreauthBid(payload))
    case 0x2b: return ok('bridge-burn', decodeBridgeBurn(payload)) ?? ok('drop', decodeDrop(payload))
    case 0x2c: return ok('dclaim', decodeDclaim(payload))
    case 0x2d: return ok('lp-add', decodeLpAddWire(payload))
    case 0x2e: return ok('lp-remove', decodeLpRemoveWire(payload))
    case 0x2f: return ok('swap-batch', decodeSwapBatchWire(payload, options.swapBatchHasArbiter))
    case 0x31: return ok('protocol-fee-claim', decodeProtocolFeeClaimWire(payload))
    case 0x32: return ok('swap-var', decodeSwapVarWire(payload))
    case 0x33: return ok('swap-route', decodeSwapRouteWire(payload))
    case 0x34: return ok('farm-init', decodeFarmInitWire(payload))
    case 0x35: return ok('lp-bond', decodeLpBondWire(payload))
    case 0x36: return ok('lp-unbond', decodeLpUnbond(payload))
    case 0x3b: return ok('lp-harvest', decodeLpHarvestWire(payload))
    case 0x3e: return ok('farm-refund', decodeFarmRefundWire(payload))
    case 0x65: return ok('crossout-mint', decodeCrossoutMint(payload))
    case 0x66: return ok('cbtc-lock', decodeCbtcLock(payload))
    case 0x67: return ok('cbtc-redeem', decodeCbtcRedeem(payload))
    case 0x68: return ok('btc-call', decodeBtcCall(payload))
    case 0x69: return ok('eth-call', decodeEthCall(payload))
    default: return null
  }
}

// ============================================================================
// Wire-Derived Output Roles & Asset Associations (structural, never consensus)
// ============================================================================

export interface AssetOutputWire {
  vout: number
  commitment: Uint8Array
  encryptedAmount: Uint8Array | null
}

/** Extract structurally decoded output commitments & vouts; null if unsupported/malformed. */
export function assetOutputWire(payload: Uint8Array): AssetOutputWire[] | null {
  switch (payload[0]) {
    case 0x21: {
      const etch = decodeCetch(payload)
      return etch ? [{ vout: 0, commitment: etch.commitment, encryptedAmount: etch.amountCt }] : null
    }
    case 0x24: {
      const mint = decodeMint(payload)
      return mint ? [{ vout: 0, commitment: mint.commitment, encryptedAmount: mint.encryptedAmount }] : null
    }
    case 0x28: {
      const mint = decodePmint(payload)
      return mint ? [{ vout: 0, commitment: mint.commitment, encryptedAmount: null }] : null
    }
    case 0x22:
    case 0x23:
    case 0x39: {
      const transfer = payload[0] === 0x39 ? decodeBoundTransfer(payload) : decodeTransfer(payload)
      return transfer?.outputs.map((output, vout) => ({ vout, ...output })) ?? null
    }
    case 0x25: {
      const burn = decodeBurn(payload)
      return burn?.outputs.map((output, vout) => ({ vout, ...output })) ?? null
    }
    case 0x26:
    case 0x3c:
    case 0x37:
    case 0x3d: {
      const variable = payload[0] === 0x37 || payload[0] === 0x3d
      const transfer = variable ? decodeAtomicVariableTransfer(payload) : decodeAtomicTransfer(payload)
      return transfer?.outputs.map((output, i) => ({
        vout: variable ? i * 2 : i,
        ...output,
      })) ?? null
    }
    case 0x5b:
    case 0x5c: {
      const bid = decodePreauthBid(payload)
      if (!bid) return null
      return [
        { vout: 0, commitment: bid.recipientCommitment, encryptedAmount: null },
        ...(bid.sellerChange ? [{ vout: 1, ...bid.sellerChange }] : []),
      ]
    }
    case 0x2d: {
      const add = decodeLpAddWire(payload)
      return add ? [{ vout: 0, commitment: add.shareCSecp, encryptedAmount: null }] : null
    }
    case 0x2e: {
      const remove = decodeLpRemoveWire(payload)
      return remove ? [
        { vout: 0, commitment: remove.recvACSecp, encryptedAmount: null },
        { vout: 1, commitment: remove.recvBCSecp, encryptedAmount: null },
      ] : null
    }
    case 0x2f: {
      const batch = decodeSwapBatchWire(payload)
      return batch?.receipts.map((receipt, i) => ({
        vout: i + 1,
        commitment: receipt.cOutSecp,
        encryptedAmount: null,
      })) ?? null
    }
    case 0x31: {
      const claim = decodeProtocolFeeClaimWire(payload)
      return claim ? [{ vout: 0, commitment: claim.claimCSecp, encryptedAmount: null }] : null
    }
    case 0x32: {
      const swap = decodeSwapVarWire(payload)
      if (!swap) return null
      return [
        { vout: 1, commitment: swap.cReceiptSecp, encryptedAmount: null },
        ...(!swap.cChangeOrSentinel.every(byte => byte === 0)
          ? [{ vout: 2, commitment: swap.cChangeOrSentinel, encryptedAmount: null }]
          : []),
      ]
    }
    case 0x33: {
      const route = decodeSwapRouteWire(payload)
      return route ? [{ vout: 1, commitment: route.cReceiptSecp, encryptedAmount: null }] : null
    }
    case 0x34: {
      const init = decodeFarmInitWire(payload)
      return init && !init.cChangeOrSentinel.every(byte => byte === 0)
        ? [{ vout: 1, commitment: init.cChangeOrSentinel, encryptedAmount: null }]
        : null
    }
    default:
      return null
  }
}

export interface OutputCandidate {
  vout: number
  role: 'asset-note' | 'pool-exit'
}

/** Parse candidate output positions from known wire layouts. */
export function outputCandidates(payload: Uint8Array): OutputCandidate[] {
  switch (payload[0]) {
    case 0x2d: {
      const add = decodeLpAddWire(payload)
      if (!add) return []
      return add.variant === 0
        ? [{ vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }]
        : [{ vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' },
           { vout: 2, role: 'asset-note' }, { vout: 3, role: 'asset-note' }]
    }
    case 0x2e:
      return decodeLpRemoveWire(payload)
        ? [{ vout: 0, role: 'asset-note' }, { vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }]
        : []
    case 0x2f: {
      const batch = decodeSwapBatchWire(payload)
      if (!batch) return []
      return [
        ...batch.receipts.map((_, i) => ({ vout: i + 1, role: 'asset-note' as const })),
        ...batch.receipts.map((_, i) => ({ vout: batch.nIntents + 1 + i, role: 'asset-note' as const })),
      ]
    }
    case 0x31:
      return decodeProtocolFeeClaimWire(payload) ? [{ vout: 0, role: 'asset-note' }] : []
    case 0x32: {
      const swap = decodeSwapVarWire(payload)
      if (!swap) return []
      return [
        { vout: 1, role: 'asset-note' },
        ...(!swap.cChangeOrSentinel.every(byte => byte === 0) ? [{ vout: 2, role: 'asset-note' as const }] : []),
        { vout: 3, role: 'asset-note' },
      ]
    }
    case 0x33:
      return decodeSwapRouteWire(payload)
        ? [{ vout: 1, role: 'asset-note' }, { vout: 2, role: 'asset-note' }]
        : []
    case 0x34:
    case 0x35:
    case 0x3b:
    case 0x3e: {
      const decoded = payload[0] === 0x34 ? decodeFarmInitWire(payload) !== null
        : payload[0] === 0x35 ? decodeLpBondWire(payload) !== null
        : payload[0] === 0x3b ? decodeLpHarvestWire(payload) !== null
        : decodeFarmRefundWire(payload) !== null
      return decoded ? [{ vout: 1, role: 'asset-note' }] : []
    }
    default:
      break
  }
  const outputs = assetOutputWire(payload)
  if (outputs) return outputs.map(output => ({ vout: output.vout, role: 'asset-note' }))
  if (payload[0] === 0x2b) {
    return decodeDrop(payload)?.kind === 'reclaim' ? [{ vout: 0, role: 'asset-note' }] : []
  }
  if (payload[0] === 0x2c) {
    return decodeDclaim(payload) ? [{ vout: 0, role: 'asset-note' }] : []
  }
  if (payload[0] === 0x36) {
    return decodeLpUnbond(payload) ? [{ vout: 1, role: 'asset-note' }] : []
  }
  if (payload[0] === 0x65) {
    return decodeCrossoutMint(payload) ? [{ vout: 0, role: 'asset-note' }] : []
  }
  if (payload[0] === 0x6D) {
    try {
      const spend = decodeBtcSpend(payload)
      return spend.exit ? [{ vout: spend.exit.exitVout, role: 'pool-exit' }] : []
    } catch {
      return []
    }
  }
  return []
}

/** Count consecutive leading decoded asset-note roles for a given opcode and payload. */
export function tacitOutputCount(op: number, payload: Uint8Array): number {
  if (payload[0] !== op) return 0
  const positions = new Set(outputCandidates(payload)
    .filter(candidate => candidate.role === 'asset-note')
    .map(candidate => candidate.vout))
  let count = 0
  while (positions.has(count)) count++
  return count
}

export interface AssetAssociation {
  candidate: Uint8Array | null
  reason: string
}

/** Conservative semantic asset association using exact typed wire decoders. */
export function candidateAssetAssociation(payload: Uint8Array, txid?: string, vout = 0): AssetAssociation {
  const op = payload[0]
  if (op === 0x21 || op === 0x27) {
    if (!(op === 0x21 ? decodeCetch(payload) : parseTPetchWirePayload(payload)))
      return { candidate: null, reason: 'Malformed etch wire shape' }
    if (!txid || !/^[0-9a-fA-F]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0 || vout > 0xffffffff)
      return { candidate: null, reason: 'Etch requires a valid reveal txid and output index' }
    return { candidate: deriveAssetId(txid, vout), reason: 'Candidate derived from etch reveal txid/vout; not protocol accepted' }
  }
  if ([0x22, 0x23, 0x24, 0x25, 0x26, 0x28, 0x2c, 0x37, 0x3c, 0x3d, 0x5b, 0x5c].includes(op)) {
    const mint = op === 0x24 ? decodeMint(payload) : null
    const pmint = op === 0x28 ? decodePmint(payload) : null
    const assetId = op === 0x24 ? mint?.assetId
      : op === 0x28 ? pmint?.assetId
      : op === 0x25 ? decodeBurn(payload)?.assetId
      : op === 0x2c ? decodeDclaim(payload)?.assetId
      : op === 0x22 || op === 0x23 ? decodeTransfer(payload)?.assetId
      : op === 0x26 || op === 0x3c ? decodeAtomicTransfer(payload)?.assetId
      : op === 0x37 || op === 0x3d ? decodeAtomicVariableTransfer(payload)?.assetId
      : decodePreauthBid(payload)?.assetId
    if (mint && bytesToHex(mint.assetId) !== bytesToHex(deriveAssetId(bytesToHex(mint.etchTxid), 0)))
      return { candidate: null, reason: 'Mint asset ID does not match its etch txid/outpoint zero' }
    if (pmint && bytesToHex(pmint.assetId) !== bytesToHex(deriveAssetId(bytesToHex(pmint.etchTxid), 0)))
      return { candidate: null, reason: 'Public mint asset ID does not match its etch txid/outpoint zero' }
    return assetId
      ? { candidate: assetId, reason: 'Candidate from exact opcode wire layout; not protocol accepted' }
      : { candidate: null, reason: 'Malformed opcode wire shape' }
  }
  if (op === 0x2d || op === 0x2e || op === 0x2f || op === 0x33 || op === 0x34) {
    if (op === 0x2d) {
      const add = decodeLpAddWire(payload)
      if (!add) return { candidate: null, reason: 'Malformed LP-add wire shape' }
      const refunds = add.variant === 0
        ? new Map([[1, add.assetA], [2, add.assetB]])
        : new Map([[2, add.assetA], [3, add.assetB]])
      const candidate = refunds.get(vout) ?? null
      return candidate
        ? { candidate, reason: 'Candidate LP-add refund asset field; not protocol accepted' }
        : { candidate: null, reason: 'LP-add minted share asset is derived from the pool ID' }
    }
    if (op === 0x2e) {
      const remove = decodeLpRemoveWire(payload)
      if (!remove) return { candidate: null, reason: 'Malformed LP-remove wire shape' }
      const candidate = vout === 0 ? remove.assetA : vout === 1 ? remove.assetB : null
      return candidate
        ? { candidate, reason: 'Candidate LP-remove receive asset field; not protocol accepted' }
        : { candidate: null, reason: 'LP-remove share-refund asset is derived from the pool ID' }
    }
    if (op === 0x2f) {
      const batch = decodeSwapBatchWire(payload)
      if (!batch) return { candidate: null, reason: 'Malformed swap-batch wire shape' }
      if (vout >= 1 && vout <= batch.nIntents) {
        const intent = batch.intents[vout - 1]!
        return { candidate: intent.direction === 0 ? batch.assetB : batch.assetA,
          reason: 'Candidate swap-batch receipt asset field; not protocol accepted' }
      }
      if (vout >= batch.nIntents + 1 && vout <= 2 * batch.nIntents) {
        const intent = batch.intents[vout - batch.nIntents - 1]!
        return { candidate: intent.direction === 0 ? batch.assetA : batch.assetB,
          reason: 'Candidate swap-batch refund asset field; not protocol accepted' }
      }
      return { candidate: null, reason: 'Swap-batch vout is outside the receipt/refund range' }
    }
    if (op === 0x33) {
      const route = decodeSwapRouteWire(payload)
      if (!route) return { candidate: null, reason: 'Malformed swap-route wire shape' }
      if (vout === 1) {
        return { candidate: route.traderOutputAssetId, reason: 'Candidate swap-route receipt asset field; not protocol accepted' }
      }
      if (vout === 2) {
        return { candidate: route.traderInputAssetId, reason: 'Candidate swap-route refund asset field; not protocol accepted' }
      }
      return { candidate: null, reason: 'Swap-route vout is outside the receipt/refund range' }
    }
    const init = decodeFarmInitWire(payload)
    if (!init) return { candidate: null, reason: 'Malformed farm-init wire shape' }
    return vout === 1
      ? { candidate: init.rewardAssetId, reason: 'Candidate farm-init change/refund asset field; not protocol accepted' }
      : { candidate: null, reason: 'Farm-init vout is outside the change/refund output' }
  }
  if (op === 0x2b && payload.length !== 161) {
    const drop = decodeDrop(payload)
    return drop
      ? { candidate: drop.assetId, reason: 'Candidate legacy drop asset; not protocol accepted' }
      : { candidate: null, reason: 'Malformed legacy drop / bridge-burn layout' }
  }
  if (op === 0x39) {
    const decoded = decodeBoundTransfer(payload)
    return decoded
      ? { candidate: decoded.assetId, reason: 'Candidate bound-transfer asset field; not protocol accepted' }
      : { candidate: null, reason: 'Malformed bound transfer wire shape' }
  }
  if (op === 0x2b || op === 0x65 || op === 0x66) {
    const decoded = op === 0x2b ? decodeBridgeBurn(payload)
      : op === 0x65 ? decodeCrossoutMint(payload) : decodeCbtcLock(payload)
    return decoded
      ? { candidate: decoded.asset, reason: 'Candidate documented asset field; not protocol accepted' }
      : { candidate: null, reason: 'Malformed cross-chain wire shape' }
  }
  if (op === 0x67) {
    return { candidate: null, reason: 'T_CBTC_REDEEM has no asset field' }
  }
  if (op === 0x6c || op === 0x6d) {
    try {
      const decoded = op === 0x6c ? decodeBtcShield(payload) : decodeBtcSpend(payload)
      return { candidate: decoded.asset, reason: 'Candidate Bitcoin shielded-pool asset field; not protocol accepted' }
    } catch {
      return { candidate: null, reason: 'Malformed Bitcoin shielded-pool wire shape' }
    }
  }
  return { candidate: null, reason: 'Unknown or ambiguous opcode asset layout' }
}
