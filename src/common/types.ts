import type { CID } from 'multiformats/cid'

// ============================================================================
// Bitcoin Core RPC types
// ============================================================================

export interface BitcoinScriptSig {
  asm?: string
  hex?: string
}

export interface BitcoinScriptPubKey {
  asm?: string
  /** Bitcoin Core's inferred descriptor, not a consensus ownership proof. */
  desc?: string
  hex?: string
  type?: string
  address?: string
  addresses?: string[]
}

export interface BitcoinPrevout {
  /** Bitcoin Core getblock verbosity 3; absent without undo information. */
  generated?: boolean
  height?: number
  /** BTC decimal number, not satoshis. */
  value: number
  scriptPubKey: BitcoinScriptPubKey
}

export interface BitcoinVin {
  txid?: string
  vout?: number
  coinbase?: string
  scriptSig?: BitcoinScriptSig
  txinwitness?: string[]
  sequence?: number
  prevout?: BitcoinPrevout
}

export interface BitcoinVout {
  value: number
  n?: number
  scriptPubKey: BitcoinScriptPubKey
}

export interface BitcoinTx {
  txid: string
  /** Raw serialized transaction hex, if RPC supplied; not the txid. */
  hex?: string
  hash?: string
  version?: number
  size?: number
  vsize?: number
  weight?: number
  locktime?: number
  fee?: number
  vin: BitcoinVin[]
  vout: BitcoinVout[]
  tx_index?: number
}

export interface DebugTx extends BitcoinTx {
  error: string
  witness_hex: string
}

export interface BitcoinBlock {
  height: number
  hash: string
  /** Bitcoin header merkle root (display-order hex); not a Tacit DAG CID. */
  merkleroot?: string
  /** Bitcoin header fields; no cryptographic inclusion check implied. */
  version?: number
  bits?: string
  nonce?: number
  previousblockhash?: string | null
  time: number
  nTx?: number
  tx: BitcoinTx[]
  debugTxs?: DebugTx[]
}

// ============================================================================
// Protocol envelope record types
// ============================================================================

export interface DecodedPayloadResult {
  ok: true
  opcode: string
}

export interface DecodedPayloadError {
  ok: false
  error: string
}

export type DecodePayloadResult = DecodedPayloadResult | DecodedPayloadError

// ============================================================================
// Indexer IPLD schema types (2-level DAG)
// ============================================================================

/** CID link alias for schema readability */
export type Link = CID

/** Witnessed Bitcoin Core verbosity-3 prevout evidence for an input. */
export interface VinPrevout {
  value: number
  script: Uint8Array
  height?: number
  generated?: boolean
}

/** IPLD VinEntry schema; witness items <= 64KB are inline bytes, > 64KB are raw (0x55) CIDv1 Links. */
export interface VinEntry {
  txid: Uint8Array
  vout: number
  sequence: number
  witness: (Uint8Array | Link)[]
  sig: Uint8Array
  prevout: VinPrevout | null
}

/** Local IPLD VoutEntry schema. */
export interface VoutEntry {
  pubkey: Uint8Array
  value: number
}

/** IPLD Tx schema; self-contained per-tx DAG-CBOR block (no raw tx duplication). */
export interface Tx {
  index: number
  txid: Uint8Array
  fee: number | null
  version: number
  locktime: number
  vin: VinEntry[]
  vout: VoutEntry[]
  /** RPC `hash` is the witness transaction ID, not the txid. */
  wtxid?: Uint8Array
  size?: number
  weight?: number
  /** Bitcoin Merkle inclusion branch (32-byte internal-order sibling hashes). */
  merkleProof?: Uint8Array[]
}

/** IPLD Block schema: 2-level DAG (Block -> Tx[]), Kubo /ipfs/<blockCid>/txs/0 traversable. */
export interface Block {
  height: number
  hash: Uint8Array
  parent: Link | null
  block: number
  tx: number
  time: number
  txs: Link[]
  v: number
  /** Complete RPC-reported Bitcoin header fields for PoW & Merkle proof verification. */
  header?: BitcoinHeaderEvidence
}

export interface BitcoinHeaderEvidence {
  previous: Uint8Array
  merkle: Uint8Array
  /** Four-byte compact target as displayed by Bitcoin Core. */
  bits: Uint8Array
  nonce: number
  version: number
  /** Total Bitcoin txs, not Tacit-filtered Block.tx. */
  nTx: number
}

// ============================================================================
// Protocol record types (etch/asset)
// ============================================================================

/** Asset metadata from a CETCH operation */
export interface Asset {
  asset_id: Uint8Array
  etch_txid: Uint8Array
  ticker: string
  decimals: number
  commitment: Uint8Array
  mint_authority: Uint8Array
  image_uri: string
  block_height: number
  time: number
  amountCt: Uint8Array
}

// ============================================================================
// Indexer IPLD range root & block index types (SPEC Sections 11-12)
// ============================================================================

export interface RangeRoot {
  v: number
  genesis: number
  from: number
  to: number
  blocks: number
  tx: number
  index: Link
}

export interface BlockIndex {
  [key: string]: Link
}

// ============================================================================
// Indexer CAR & internal types
// ============================================================================

export interface EncodedNode {
  cid: CID
  bytes: Uint8Array
}

export interface EncodedNodeWithValue extends EncodedNode {
  node: unknown
}

export type CidMap = Map<string, EncodedNode | EncodedNodeWithValue>

export interface ProcessedBlock {
  blockCid: CID
  blockBytes: Uint8Array
  tacitTxCount: number
  cids: CidMap
}

// ============================================================================
// Config types
// ============================================================================


export type BitcoinNetwork = 'mainnet' | 'testnet' | 'testnet4' | 'signet' | 'regtest'

export interface DagTacitConfig {
  bitcoinRpcUrl: string
  bitcoinNetwork: BitcoinNetwork
  startHeight: number
  reorgDepth: number
  ipfsApiUrl: string
  ipfsGatewayUrl: string
}

export interface PinServiceConfig {
  kind: 'kubo' | 'lighthouse' | 'pinata' | 'filecoin' | 'custom'
  apiKey: string
  apiUrl: string
}

// ============================================================================
// RPC client types
// ============================================================================

export type RpcMethod = string
export type RpcParams = (string | number | boolean | unknown)[]

export type BitcoinRpcClient = (method: RpcMethod, params?: RpcParams) => Promise<unknown>
