import * as dagCbor from '@ipld/dag-cbor'
import * as rawCodec from 'multiformats/codecs/raw'
import { sha256 as sha256Hasher } from 'multiformats/hashes/sha2'
import type { BitcoinNetwork, DagTacitConfig, PinServiceConfig } from './types.ts'

// ============================================================================
// Schema & Protocol constants
// ============================================================================

export const SCHEMA_VERSION = 1
export const TACIT_GENESIS_HEIGHT = 948242
// Public signet's deployed relay starts at block 333593
// (tacit-spec/praxis/sol/README.md); upstream scans otherwise use tip-2016.
export const SIGNET_INIT_HEIGHT = 333593

export type { BitcoinNetwork }

export const NETWORK_INIT_HEIGHTS: Record<BitcoinNetwork, number> = {
  mainnet: TACIT_GENESIS_HEIGHT,
  testnet: 0,
  testnet4: 0,
  signet: SIGNET_INIT_HEIGHT,
  regtest: 0,
}

export function normalizeNetwork(raw?: string): BitcoinNetwork {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value || value === 'mainnet' || value === 'main') return 'mainnet'
  if (value === 'testnet' || value === 'test') return 'testnet'
  if (value === 'testnet4') return 'testnet4'
  if (value === 'signet') return 'signet'
  if (value === 'regtest') return 'regtest'
  throw new Error(`Unsupported Bitcoin network: ${raw}`)
}

// ============================================================================
// Tacit envelope constants
// ============================================================================

export const MAGIC = new Uint8Array([0x54, 0x41, 0x43, 0x49, 0x54]) // "TACIT"
export const VERSION = 0x01

// Bitcoin script opcodes used in envelope decoding
export const OP_0 = 0x00
export const OP_PUSHDATA1 = 0x4c
export const OP_PUSHDATA2 = 0x4d
export const OP_PUSHDATA4 = 0x4e
export const OP_1NEGATE = 0x4f
export const OP_1 = 0x51
export const OP_16 = 0x60
export const OP_IF = 0x63
export const OP_NOTIF = 0x64
export const OP_ENDIF = 0x68

// ============================================================================
// IPLD multicodec constants
// ============================================================================

export const DAG_CBOR_CODE = dagCbor.code
export const RAW_CODEC = rawCodec.code
export const SHA256_CODE = sha256Hasher.code
/** Witness items larger than 64 KB are linked as raw (0x55) + sha2-256 CIDv1 blocks inside the Block CAR to stay safely under IPFS's 1 MiB Bitswap limit. */
export const LARGE_WITNESS_LINK_BYTES = 65536

// ============================================================================
// Environment config loader (Node.js — browser consumers pass config objects)
// ============================================================================

const DEFAULT_IPFS_API = 'http://127.0.0.1:5001'
const DEFAULT_IPFS_GATEWAY = 'http://127.0.0.1:8080'

const NETWORK_ENV_KEYS: Record<BitcoinNetwork, readonly string[]> = {
  mainnet: ['MAINNET'],
  testnet: ['TESTNET'],
  testnet4: ['TESTNET4'],
  signet: ['SIGNET'],
  regtest: ['REGTEST'],
}

function readEnv(key: string): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined
  const value = process.env[key]
  return value !== undefined && value !== '' ? value : undefined
}

function readNetworkEnv(prefix: string, network: BitcoinNetwork): string | undefined {
  for (const suffix of NETWORK_ENV_KEYS[network]) {
    const val = readEnv(`${prefix}_${suffix}`)
    if (val !== undefined) return val
  }
  return readEnv(prefix)
}

export interface LoadConfigOverrides {
  network?: string
  rpcUrl?: string
  startHeight?: number
}

export function loadConfig(overrides: LoadConfigOverrides = {}): DagTacitConfig {
  const bitcoinNetwork = normalizeNetwork(overrides.network ?? readEnv('BITCOIN_NETWORK'))
  const bitcoinRpcUrl = overrides.rpcUrl ?? readNetworkEnv('BITCOIN_RPC_URL', bitcoinNetwork) ?? ''
  const rawStartHeight = readNetworkEnv('START_HEIGHT', bitcoinNetwork)
  const startHeight = overrides.startHeight !== undefined
    ? overrides.startHeight
    : rawStartHeight !== undefined
      ? Number(rawStartHeight)
      : NETWORK_INIT_HEIGHTS[bitcoinNetwork]

  return {
    bitcoinRpcUrl,
    bitcoinNetwork,
    startHeight,
    reorgDepth: Number(readEnv('REORG_DEPTH') ?? '6'),
    ipfsApiUrl: readEnv('IPFS_API_URL') ?? DEFAULT_IPFS_API,
    ipfsGatewayUrl: readEnv('IPFS_GATEWAY_URL') ?? DEFAULT_IPFS_GATEWAY,
  }
}

// ============================================================================
// Pinning-service helpers
// ============================================================================

/** Build a PinServiceConfig from environment variables */
export function loadPinConfig(): PinServiceConfig {
  const kind = ((typeof process !== 'undefined' && process.env?.PIN_SERVICE) || 'kubo') as PinServiceConfig['kind']
  const apiKey = (typeof process !== 'undefined' && process.env?.PIN_API_KEY) || ''
  const apiUrl = (typeof process !== 'undefined' && process.env?.PIN_API_URL) || ''
  return { kind, apiKey, apiUrl }
}
