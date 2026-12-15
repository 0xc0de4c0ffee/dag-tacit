#!/usr/bin/env bun
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CID } from 'multiformats/cid'
import type { BitcoinBlock } from '../../src/common/index.ts'
import { createBitcoinRpcClient, fetchVerboseBlockWithPrevouts } from '../../scripts/lib/infra.ts'
import { createOfflineHeliaClient } from './client.ts'
import { HELIA_CLIENT_ROOT, resolveHeliaConfig, type HeliaClientConfig, type HeliaClientInit } from './config.ts'
import { indexBlockWithHelia, loadBlockFromFile, type HeliaIndexedBlock } from './indexer.ts'

const FIXTURE_DIR = resolve(HELIA_CLIENT_ROOT, '../tests/fixtures')

interface CliOptions extends HeliaClientInit {
  help: boolean
  fixtures: boolean
}

function flagValue(argv: string[], name: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1] ?? null
    if (argv[i]!.startsWith(`${name}=`)) return argv[i]!.slice(name.length + 1)
  }
  return null
}

function parseCli(argv: string[]): CliOptions {
  const network = flagValue(argv, '--network') ?? undefined
  const rpcUrl = flagValue(argv, '--rpc-url') ?? undefined
  const storeDir = flagValue(argv, '--store-dir') ?? undefined
  const fromRaw = flagValue(argv, '--from')
  const countRaw = flagValue(argv, '--count')
  const enabledRaw = flagValue(argv, '--network-enabled')
  return {
    help: argv.includes('--help') || argv.includes('-h'),
    fixtures: argv.includes('--fixtures'),
    ...(network ? { network } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(storeDir ? { storeDir } : {}),
    ...(fromRaw !== null ? { fromHeight: Number(fromRaw) } : {}),
    ...(countRaw !== null ? { count: Number(countRaw) } : {}),
    ...(enabledRaw !== null ? { networkEnabled: enabledRaw !== 'false' && enabledRaw !== '0' } : {}),
    ...(argv.includes('--online') ? { networkEnabled: true } : {}),
  }
}

function usage(): void {
  console.log(`Usage: bun src/index-mainnet.ts [options]

Index up to --count blocks through the canonical src/indexer CAR builder,
import each CAR into a local Helia FsBlockstore, then re-export one CAR per
Tacit-bearing block. Offline mode is the default: no libp2p, routers, or
block brokers are started.

Options:
  --network <name>        mainnet | testnet | testnet4 | signet | regtest (default mainnet)
  --from <height>         first Bitcoin height (default network init height)
  --count <n>             maximum blocks to scan (default 100)
  --rpc-url <url>         Bitcoin Core JSON-RPC URL
  --fixtures              force local ../tests/fixtures/block-<height>.json input
  --store-dir <dir>       Helia store root (default .helia-store/<network>)
  --online                start Helia networking (off by default)
  --help                  show this help
`)
}

async function* sourceBlocks(config: HeliaClientConfig, fixturesOnly: boolean): AsyncGenerator<BitcoinBlock> {
  const useFixtures = fixturesOnly || config.rpcUrl === '' || config.rpcUrl.includes('YOUR_KEY')
  if (useFixtures && config.network !== 'mainnet') {
    throw new Error(`No RPC configured for ${config.network}; bundled fixtures are mainnet genesis blocks only`)
  }
  const rpc = useFixtures ? null : createBitcoinRpcClient(config.rpcUrl, 30_000)

  for (let i = 0; i < config.count; i++) {
    const height = config.fromHeight + i
    if (rpc === null) {
      const path = resolve(FIXTURE_DIR, `block-${height}.json`)
      if (!existsSync(path)) return
      yield loadBlockFromFile(path)
    } else {
      yield await fetchVerboseBlockWithPrevouts(rpc, height)
    }
  }
}

const options = parseCli(process.argv.slice(2))
if (options.help) {
  usage()
  process.exit(0)
}

const config = resolveHeliaConfig(options)
const client = await createOfflineHeliaClient(config)
const carDir = resolve(config.storeDir, 'cars')
mkdirSync(carDir, { recursive: true })

let scanned = 0
let indexed = 0
let tacitTxCount = 0
let carBytes = 0
let parityEntries = 0
let parityBytes = 0
const cars: string[] = []
const results: HeliaIndexedBlock[] = []
let prevBlockCid: CID | null = null

try {
  for await (const block of sourceBlocks(config, options.fixtures)) {
    scanned++
    const result = await indexBlockWithHelia(client, block, indexed, prevBlockCid, {
      allBlockTxids: block.nTx === block.tx.length ? block.tx.map(tx => tx.txid) : undefined,
    })
    if (!result) continue

    results.push(result)
    prevBlockCid = result.blockCid
    indexed++
    tacitTxCount += result.tacitTxCount
    parityEntries += result.parity?.checkedEntries ?? 0
    parityBytes += result.parity?.checkedBytes ?? 0

    const car = await client.exportCar(result.blockCid)
    carBytes += car.length
    const path = resolve(carDir, `block-${block.height}-${result.blockCid.toString()}.car`)
    writeFileSync(path, car)
    cars.push(path)
    console.log(`[index] #${block.height} tacitTx=${result.tacitTxCount} cid=${result.blockCid.toString()} car=${path}`)
  }

  const stats = await client.blockstoreStats()
  console.log(JSON.stringify({
    network: config.network,
    networkEnabled: config.networkEnabled,
    storeDir: config.storeDir,
    scanned,
    indexed,
    tacitTxCount,
    parity: {
      ok: true,
      checkedEntries: parityEntries,
      checkedBytes: parityBytes,
    },
    cars: cars.length,
    carBytes,
    blockstore: stats,
    tipCid: results.at(-1)?.blockCid.toString() ?? null,
  }, null, 2))
} finally {
  await client.close()
}
