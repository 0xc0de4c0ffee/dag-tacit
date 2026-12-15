#!/usr/bin/env bun
import { existsSync, readFileSync } from 'fs'
import { basename, resolve } from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import { CarReader } from '@ipld/car'
import { loadConfig, TACIT_GENESIS_HEIGHT } from '../../src/common/index.ts'
import { createBitcoinRpcClient } from '../lib/infra.ts'
import { loadDotEnv, NETWORK_CLI_HELP, parseNetworkCli } from '../utils.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
loadDotEnv(ROOT)
const cfg = loadConfig()
const DEFAULT_API = cfg.ipfsApiUrl
const DEFAULT_GATEWAY = cfg.ipfsGatewayUrl

function getRuntimeCli(args: string[]) {
  return parseNetworkCli(args, ROOT)
}

async function getTipHeight(rpcUrl = cfg.bitcoinRpcUrl): Promise<number> {
  const rpc = createBitcoinRpcClient(rpcUrl)
  return rpc('getblockcount') as Promise<number>
}

function getLastStoredHeight(dataRoot = resolve(ROOT, 'out')): number | null {
  const indexFile = resolve(dataRoot, 'tacit-blocks', 'index.json')
  if (!existsSync(indexFile)) return null
  const index = JSON.parse(readFileSync(indexFile, 'utf8')) as { blocks?: { height: number }[] }
  const blocks = index.blocks || []
  if (blocks.length === 0) return null
  return blocks[blocks.length - 1].height
}

const argv = process.argv.slice(2)
const flags = new Map<string, string | boolean>()
const positionals: string[] = []

const BOOLEAN_FLAGS = new Set([
  '--dry-run', '--verbose', '-v', '--help', '-h',
  '--mainnet', '--signet', '--testnet', '--testnet4', '--regtest',
])

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg.startsWith('-')) {
    const [key, inline] = arg.split('=', 2)
    if (inline !== undefined) flags.set(key, inline)
    else if (!BOOLEAN_FLAGS.has(key) && argv[i + 1] && !argv[i + 1].startsWith('-')) flags.set(key, argv[++i])
    else flags.set(key, true)
  } else {
    positionals.push(arg)
  }
}

const api = String(flags.get('--api') ?? process.env.IPFS_API_URL ?? DEFAULT_API).replace(/\/$/, '')
const gateway = String(flags.get('--gateway') ?? process.env.IPFS_GATEWAY_URL ?? DEFAULT_GATEWAY).replace(/\/$/, '')
const pinRoots = flags.get('--pin-roots') !== 'false'
const dryRun = flags.has('--dry-run')
const verbose = flags.has('--verbose') || flags.has('-v')
const threads = Math.max(1, Number(flags.get('--threads') ?? flags.get('-t') ?? 3))

function domainOnly(url: string): string {
  try { return new URL(url).hostname } catch { return url }
}

function usage(): never {
  console.error(`Usage:
  bun run import --block <height>
  bun run import -b <height>
  bun run import --range <start> <end>
  bun run import -r <start>-<end>
  bun run import --day <YYYY-MM-DD>
  bun run import -d <YYYY-MM-DD>
  bun run import --from <btc-height> --to <btc-height>
  bun run import --file <path.car>

Options:
  --api <url>          IPFS API URL, default ${DEFAULT_API}
  --gateway <url>      Gateway URL for printed root links, default ${DEFAULT_GATEWAY}
  --pin-roots=false    Do not pin imported roots
  --dry-run            Resolve and inspect CAR without importing
  --threads, -t <n>    Import concurrency (default: 3)
  --verbose, -v        Show full API URLs and curl commands
  --from <height>      Start BTC height (inclusive). Defaults to last stored block, or network init height.
  --to <height>        End BTC height (inclusive). Defaults to current chain tip.

${NETWORK_CLI_HELP}`)
  process.exit(0)
}

export function carPathForArgs(flags: Map<string, string | boolean>, positionals: string[], root = ROOT, dataRoot = resolve(root, 'out')): string {
  const carDir = resolve(dataRoot, 'car')
  const command = positionals[0]
  const commandValue = positionals[1]

  function readCarIndex(): { blocks?: { btc_from: number; btc_to: number; file: string }[]; range?: { btc_from: number; btc_to: number; file: string; day?: string }[]; daily?: { day: string; file: string }[] } {
    const file = resolve(carDir, 'index.json')
    if (!existsSync(file)) throw new Error(`CAR index not found: ${file}`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }

  function findOne<T extends { file: string }>(cars: T[], predicate: (c: T) => boolean, label: string): string {
    const matches = cars.filter(predicate)
    if (matches.length !== 1) throw new Error(`Expected exactly one ${label} CAR, found ${matches.length}`)
    return resolve(carDir, matches[0].file)
  }

  function flag(...names: string[]): string | boolean | undefined {
    for (const name of names) if (flags.has(name)) return flags.get(name)
    return undefined
  }

  function requireFlagValue(...names: string[]): string {
    const value = flag(...names)
    if (!value || value === true) throw new Error(`Missing value for ${names.join('/')}`)
    return String(value)
  }

  function parseRange(value: string | boolean | undefined, fallbackEnd?: string): { from: number; to: number } {
    const text = String(value)
    if (text.includes('-')) {
      const [from, to] = text.split('-', 2).map(Number)
      return { from, to }
    }
    return { from: Number(text), to: Number(fallbackEnd) }
  }

  if (flags.has('--file') || flags.has('-f') || command === 'file') {
    return resolve(root, flags.has('--file') || flags.has('-f') ? requireFlagValue('--file', '-f') : (commandValue || ''))
  }
  if (flags.has('--block') || flags.has('-b') || command === 'block') {
    const height = flags.has('--block') || flags.has('-b') ? requireFlagValue('--block', '-b') : commandValue
    if (!height) throw new Error('Missing block height')
    const index = readCarIndex()
    return findOne(index.blocks || [], c => String(c.btc_from) === height && c.btc_from === c.btc_to, 'block')
  }
  if (flags.has('--range') || flags.has('-r') || command === 'range') {
    const value = flags.has('--range') || flags.has('-r') ? requireFlagValue('--range', '-r') : commandValue
    const fallbackEnd = flags.has('--range') || flags.has('-r') ? positionals[0] : positionals[2]
    const { from, to } = parseRange(value, fallbackEnd)
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('Missing range end')
    const index = readCarIndex()
    return findOne(index.range || [], c => c.btc_from <= from && c.btc_to >= to, 'range')
  }
  if (flags.has('--day') || flags.has('-d') || command === 'day') {
    const day = flags.has('--day') || flags.has('-d') ? requireFlagValue('--day', '-d') : commandValue
    if (!day) throw new Error('Missing day')
    const index = readCarIndex()
    return findOne(index.daily || [], c => c.day === day, 'daily')
  }
  throw new Error('Missing CAR selector')
}

export async function readRoots(file: string): Promise<string[]> {
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
  const reader = await CarReader.fromBytes(bytes)
  const roots = await reader.getRoots()
  return roots.map(cid => cid.toString())
}

async function importCar(file: string): Promise<string> {
  const form = new FormData()
  form.append('file', Bun.file(file), basename(file))
  const params = new URLSearchParams()
  params.set('pin-roots', String(pinRoots))
  params.set('stats', 'true')
  const res = await fetch(`${api}/api/v0/dag/import?${params}`, {
    method: 'POST',
    body: form
  })
  const body = await res.text()
  if (!res.ok) throw new Error(`IPFS import failed (${res.status}): ${body}`)
  return body.trim()
}

export async function resolveFiles(
  flags: Map<string, string | boolean>,
  positionals: string[],
  root = ROOT,
  options?: { dataRoot?: string; startHeight?: number; rpcUrl?: string }
): Promise<string[]> {
  const dataRoot = options?.dataRoot ?? resolve(root, 'out')
  const carDir = resolve(dataRoot, 'car')
  if (flags.has('--from') || flags.has('--to')) {
    let from = flags.has('--from') ? Number(flags.get('--from')) : null
    let to = flags.has('--to') ? Number(flags.get('--to')) : null

    if (from !== null && !Number.isFinite(from)) throw new Error(`Invalid --from value: ${flags.get('--from')}`)
    if (to !== null && !Number.isFinite(to)) throw new Error(`Invalid --to value: ${flags.get('--to')}`)

    if (from === null) {
      from = getLastStoredHeight(dataRoot) ?? options?.startHeight ?? TACIT_GENESIS_HEIGHT
      if (verbose) console.log(`[resolve] --from not set; using stored/genesis: ${from}`)
    }
    if (to === null) {
      to = await getTipHeight(options?.rpcUrl ?? cfg.bitcoinRpcUrl)
      if (verbose) console.log(`[resolve] --to not set; using chain tip: ${to}`)
    }

    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('Invalid range')
    if (from > to) throw new Error(`Invalid range: from (${from}) > to (${to})`)

    const indexFile = resolve(carDir, 'index.json')
    if (!existsSync(indexFile)) throw new Error(`CAR index not found: ${indexFile}`)
    const index = JSON.parse(readFileSync(indexFile, 'utf8')) as { blocks?: { btc_from: number; btc_to: number; file: string }[] }
    const matches = (index.blocks || []).filter(c => c.btc_from >= from && c.btc_to <= to)
    if (matches.length === 0) throw new Error(`No block CARs found in range ${from}-${to}`)
    return matches.map(m => resolve(carDir, m.file))
  }
  return [carPathForArgs(flags, positionals, root, dataRoot)]
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (flags.has('--help') || flags.has('-h')) usage()
  try {
    const cli = getRuntimeCli(argv)
    const files = await resolveFiles(flags, positionals, ROOT, {
      dataRoot: cli.dataRoot,
      startHeight: cli.config.startHeight,
      rpcUrl: cli.config.bitcoinRpcUrl,
    })
    if (files.length === 0) {
      console.log('[done] No CAR files to import')
      process.exit(0)
    }

    async function importOne(file: string): Promise<void> {
      if (!existsSync(file)) throw new Error(`CAR file not found: ${file}`)
      const roots = await readRoots(file)
      console.log(`[car] ${file}`)
      console.log(`[roots] ${roots.join(', ')}`)
      for (const root of roots) {
        if (verbose) console.log(`[dag-get] curl -X POST '${api}/api/v0/dag/get?arg=${root}'`)
        console.log(`[gateway] ${gateway}/ipfs/${root}`)
      }
      if (dryRun) return
      console.log(`[ipfs] importing via ${domainOnly(api)} pinRoots=${pinRoots}`)
      const output = await importCar(file)
      if (output) console.log(output)
    }

    let idx = 0
    const errors: Error[] = []
    await Promise.all(Array.from({ length: threads }, async () => {
      while (true) {
        const i = idx++
        if (i >= files.length) return
        try {
          await importOne(files[i])
        } catch (e) {
          errors.push(e as Error)
        }
      }
    }))

    if (errors.length > 0) throw errors[0]
    console.log(`[done] ${files.length} CAR(s) imported (${threads}x concurrency)`)
  } catch (e) {
    console.error(`[error] ${(e as Error).message}`)
    process.exit(1)
  }
}
