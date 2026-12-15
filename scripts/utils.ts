import { existsSync, readFileSync } from 'fs'
import { CID } from 'multiformats/cid'
import { resolve } from 'path'
import { loadConfig, normalizeNetwork, type BitcoinNetwork } from '../src/common/index.ts'
import type { DagTacitConfig } from '../src/common/index.ts'
import { bytesToHex } from '../src/indexer/index.ts'
import { outputRoot } from './blocks/output-root.ts'

/** Parse a CLI flag value from argv */
export function flagValue(argv: string[], ...names: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    for (const name of names) {
      if (arg === name) return argv[i + 1] ?? null
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
    }
  }
  return null
}

/** Load .env fallback without overwriting variables already set in process.env */
export function loadDotEnv(root: string): void {
  const envPath = resolve(root, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (!process.env[key]) process.env[key] = val
  }
}

const NETWORK_FLAGS: ReadonlyArray<readonly [string, BitcoinNetwork]> = [
  ['--mainnet', 'mainnet'],
  ['--signet', 'signet'],
  ['--testnet', 'testnet'],
  ['--testnet4', 'testnet4'],
  ['--regtest', 'regtest'],
]

export interface NetworkCliContext {
  network: BitcoinNetwork
  config: DagTacitConfig
  dataRoot: string
  explicitNetworkFlag: boolean
}

export const NETWORK_CLI_HELP = `Network & IO Options:
  --mainnet          Bitcoin mainnet (default; init height: START_HEIGHT_MAINNET or 948242)
  --signet           Public signet (init height: START_HEIGHT_SIGNET or 333593)
  --testnet          Public testnet3 (outputs under out/testnet/default unless --out is set)
  --testnet4         Public testnet4 (outputs under out/testnet4/default unless --out is set)
  --regtest          Local regtest (outputs under out/regtest/default)
  --network <name>   Explicit network name
  --rpc-url <url>    Override BITCOIN_RPC_URL[_<NETWORK>] for this run
  --out <dir>        Override DAG_TACIT_OUT output root (must stay under out/)`

/** Resolve active Bitcoin network, RPC/start-height config, and isolated output root from CLI flags + env */
export function parseNetworkCli(argv: string[], root: string): NetworkCliContext {
  const matched: BitcoinNetwork[] = []
  for (const [flag, net] of NETWORK_FLAGS) {
    if (argv.includes(flag)) matched.push(net)
  }
  const namedNetwork = flagValue(argv, '--network')
  if (namedNetwork !== null) matched.push(normalizeNetwork(namedNetwork))

  const distinct = [...new Set(matched)]
  if (distinct.length > 1) {
    throw new Error(`Conflicting network flags: ${distinct.join(', ')}`)
  }

  const explicitNetworkFlag = distinct.length === 1
  const rpcUrl = flagValue(argv, '--rpc-url') ?? undefined
  const outFlag = flagValue(argv, '--out') ?? undefined
  const config = loadConfig({
    network: distinct[0],
    rpcUrl,
  })
  const network = config.bitcoinNetwork as BitcoinNetwork
  const envOut = process.env.DAG_TACIT_OUT || undefined
  const requestedOut = outFlag ?? envOut ?? (explicitNetworkFlag && network !== 'mainnet' ? `out/${network}/default` : undefined)
  const dataRoot = outputRoot(root, network, requestedOut)

  return { network, config, dataRoot, explicitNetworkFlag }
}

/** Load a block JSON file */
export function loadBlockFile(path: string): { txs?: unknown[]; tx?: unknown[]; time?: number; [key: string]: unknown } {
  return JSON.parse(readFileSync(path, 'utf8'))
}

// ============================================================================
// JSON / Date Formatting Helpers
// ============================================================================

/** Recursively convert Uint8Arrays → hex strings and CIDs → strings for JSON output */
export function jsonNode(value: unknown): unknown {
  if (value instanceof Uint8Array) return bytesToHex(value)
  if (value instanceof CID) return value.toString()
  if (Array.isArray(value)) return value.map(jsonNode)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = jsonNode(v)
    return out
  }
  return value
}

/** Format a Unix timestamp as YYYY-MM-DD */
export function utcDay(time: number): string {
  return new Date(time * 1000).toISOString().slice(0, 10)
}
