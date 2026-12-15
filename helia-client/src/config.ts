import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NETWORK_INIT_HEIGHTS, normalizeNetwork, type BitcoinNetwork } from '../../src/common/index.ts'

export const HELIA_CLIENT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_BLOCK_COUNT = 100

export interface HeliaNetworkConfig {
  network: BitcoinNetwork
  initHeight: number
  defaultStoreDir: string
}

export const HELIA_NETWORKS: Record<BitcoinNetwork, HeliaNetworkConfig> = {
  mainnet: {
    network: 'mainnet',
    initHeight: NETWORK_INIT_HEIGHTS.mainnet,
    defaultStoreDir: resolve(HELIA_CLIENT_ROOT, '.helia-store/mainnet'),
  },
  testnet: {
    network: 'testnet',
    initHeight: NETWORK_INIT_HEIGHTS.testnet,
    defaultStoreDir: resolve(HELIA_CLIENT_ROOT, '.helia-store/testnet'),
  },
  testnet4: {
    network: 'testnet4',
    initHeight: NETWORK_INIT_HEIGHTS.testnet4,
    defaultStoreDir: resolve(HELIA_CLIENT_ROOT, '.helia-store/testnet4'),
  },
  signet: {
    network: 'signet',
    initHeight: NETWORK_INIT_HEIGHTS.signet,
    defaultStoreDir: resolve(HELIA_CLIENT_ROOT, '.helia-store/signet'),
  },
  regtest: {
    network: 'regtest',
    initHeight: NETWORK_INIT_HEIGHTS.regtest,
    defaultStoreDir: resolve(HELIA_CLIENT_ROOT, '.helia-store/regtest'),
  },
}

export interface HeliaClientConfig {
  network: BitcoinNetwork
  /** Disabled by default: the local FsBlockstore is the only block source. */
  networkEnabled: boolean
  /** Root of the persistent filesystem store; child blockstore/datastore dirs are created inside it. */
  storeDir: string
  /** Bitcoin Core JSON-RPC endpoint; empty means use local fixtures/fail closed instead of fetching. */
  rpcUrl: string
  fromHeight: number
  count: number
}

export type HeliaClientInit = Omit<Partial<HeliaClientConfig>, 'network'> & { network?: string }

function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function envFlag(name: string): boolean | undefined {
  const value = env(name)?.toLowerCase()
  if (value === undefined) return undefined
  if (value === '1' || value === 'true' || value === 'yes') return true
  if (value === '0' || value === 'false' || value === 'no') return false
  throw new Error(`Invalid boolean ${name}: ${value}`)
}

function networkEnvSuffix(network: BitcoinNetwork): string {
  return network.toUpperCase()
}

/** Resolve CLI/env overrides into a deterministic offline-first client config. */
export function resolveHeliaConfig(init: HeliaClientInit = {}): HeliaClientConfig {
  const network = normalizeNetwork(init.network ?? env('HELIA_NETWORK') ?? env('BITCOIN_NETWORK'))
  const suffix = networkEnvSuffix(network)
  const defaults = HELIA_NETWORKS[network]
  const fromHeight = init.fromHeight ??
    Number(env(`START_HEIGHT_${suffix}`) ?? env('START_HEIGHT') ?? defaults.initHeight)
  const count = init.count ?? Number(env('HELIA_COUNT') ?? DEFAULT_BLOCK_COUNT)
  const storeDir = init.storeDir ?? env('HELIA_STORE_DIR') ?? defaults.defaultStoreDir

  if (!Number.isSafeInteger(fromHeight) || fromHeight < 0) {
    throw new RangeError(`Invalid fromHeight for ${network}: ${fromHeight}`)
  }
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`Invalid block count: ${count}`)
  }

  return {
    network,
    networkEnabled: init.networkEnabled ?? envFlag('HELIA_NETWORK_ENABLED') ?? false,
    storeDir: isAbsolute(storeDir) ? storeDir : resolve(HELIA_CLIENT_ROOT, storeDir),
    rpcUrl: init.rpcUrl ?? env(`BITCOIN_RPC_URL_${suffix}`) ?? env('BITCOIN_RPC_URL') ?? '',
    fromHeight,
    count,
  }
}
