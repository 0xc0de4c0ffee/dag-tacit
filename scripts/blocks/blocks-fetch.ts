#!/usr/bin/env bun
import { writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { CID } from 'multiformats/cid'
import { createBitcoinRpcClient, fetchVerboseBlockWithPrevouts } from '../lib/infra.ts'
import { TacitEnvelopeScanner as EnvelopeIndexer, isIndexable } from '../../src/validator/envelope.ts'
import { captureRpcTx, validateRpcBlock } from '../../src/validator/bitcoin.ts'
import { bytesToHex, processBlock } from '../../src/indexer/index.ts'
import { buildBlockCarFile } from '../../src/indexer/car.ts'
import { flagValue, jsonNode, loadDotEnv, NETWORK_CLI_HELP, parseNetworkCli, utcDay } from '../utils.ts'
import type { BitcoinBlock, BitcoinTx, DebugTx, ProcessedBlock } from '../../src/common/index.ts'
import { nextFetchedBlock } from './fetch-progress.ts'
import { assertRpcNetwork } from './rpc-network.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')

loadDotEnv(ROOT)

const argv = process.argv.slice(2)

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Usage: bun run fetch [options]

Fetch Bitcoin blocks via RPC, filter Tacit transactions, and store artifacts.
Outputs live under DAG_TACIT_OUT / --out (default out/ on mainnet; out/<network>/default when a network flag is passed).

Outputs:
  Raw tacit-block JSON (always):         <dataRoot>/tacit-blocks/
  CAR files (with --car / --debug):      <dataRoot>/car/blocks/     ← RECOMMENDED
  DAG-CBOR JSON (with --dag / --debug):  <dataRoot>/dag-nodes/
  Raw RPC blocks (with --debug):         <dataRoot>/raw-rpc/        ← full RPC block JSON

Options:
  --from <height>    Starting BTC block height (default: resume from index or network init height)
  --to <height>      Ending BTC block height (default: chain tip)
  --force            Re-fetch an explicit --from/--to range (never wipe all raw captures)
  --car              Build CAR files (primary output format)
  --dag              Build DAG-CBOR JSON files (debug/testing only)
  --debug            Write raw RPC blocks, DAG-CBOR JSON, CAR files, and per-block debug JSON
  -t, --threads N    Concurrency (default: 5)
  --help, -h         Show this help

${NETWORK_CLI_HELP}`)
  process.exit(0)
}

const cli = parseNetworkCli(argv, ROOT)
const config = cli.config
const DATA_ROOT = cli.dataRoot
const OUT_DIR = resolve(DATA_ROOT, 'tacit-blocks')
const DAG_DIR = resolve(DATA_ROOT, 'dag-nodes')
const CAR_DIR = resolve(DATA_ROOT, 'car', 'blocks')
const DEBUG_DIR = resolve(DATA_ROOT, 'debug')
const RAW_RPC_DIR = resolve(DATA_ROOT, 'raw-rpc')
const OUT_REL = OUT_DIR

const START_HEIGHT = config.startHeight
const force = argv.includes('--force')
const writeDebug = argv.includes('--debug')
const writeDag = argv.includes('--dag') || writeDebug
const writeCar = argv.includes('--car') || writeDebug

if (!Number.isSafeInteger(START_HEIGHT) || START_HEIGHT < 0)
  throw new Error(`Invalid START_HEIGHT for ${config.bitcoinNetwork}: ${START_HEIGHT}`)
mkdirSync(OUT_DIR, { recursive: true })
mkdirSync(DAG_DIR, { recursive: true })
mkdirSync(CAR_DIR, { recursive: true })
mkdirSync(DEBUG_DIR, { recursive: true })
if (writeDebug) mkdirSync(RAW_RPC_DIR, { recursive: true })

const VALUE_FLAGS = ['-t', '--thread', '--threads', '--from', '--to', '--out', '--rpc-url', '--network']
const positional = argv.filter((a, i) => !a.startsWith('-') && !VALUE_FLAGS.includes(argv[i - 1]))

if (force && (!flagValue(argv, '--from') || !flagValue(argv, '--to'))) {
  console.error('--force requires explicit --from and --to heights; refusing unbounded raw-capture replacement')
  process.exit(1)
}

if (!config.bitcoinRpcUrl || config.bitcoinRpcUrl.includes('YOUR_KEY')) {
  console.error(`Error: Bitcoin RPC URL not configured for ${config.bitcoinNetwork}`)
  console.error('Copy .env.example to .env and set BITCOIN_RPC_URL_<NETWORK>, or pass --rpc-url <url>')
  process.exit(1)
}

const CONCURRENCY = Math.max(1, parseInt(flagValue(argv, '-t', '--thread', '--threads') || '5'))
const rpc = createBitcoinRpcClient(config.bitcoinRpcUrl)
await assertRpcNetwork(rpc, config.bitcoinNetwork)
const envelopeIndexer = new EnvelopeIndexer()
let active = 0

function tacitBlockFile(tacitBlock: number, height: number): string {
  return `dag-tacit-${tacitBlock}-${height}.json`
}

interface FetchedBlock {
  height: number
  hash: string
  previousblockhash: string | null
  time: number
  merkleroot?: string
  version?: number
  bits?: string
  nonce?: number
  tx_count: number
  tacit_count: number
  debug_count: number
  txs: BitcoinTx[]
  debug_txs: DebugTx[]
  allTxids?: string[]
  rawRpcBlock?: BitcoinBlock
}

async function fetchBlock(height: number): Promise<FetchedBlock | null> {
  const tFetch = Date.now()
  active++
  console.log(`[fetch] #${height} getblock start active=${active}`)
  try {
    const block = await fetchVerboseBlockWithPrevouts(rpc, height)
    validateRpcBlock(block, height)
    console.log(`[fetch] #${height} getblock done: ${block.nTx} txs in ${((Date.now() - tFetch) / 1000).toFixed(2)}s active=${active}`)

    const tScan = Date.now()
    const tacitTxs: BitcoinTx[] = []
    const debugTxs: DebugTx[] = []
    let candidates = 0
    for (let txIndex = 0; txIndex < block.tx.length; txIndex++) {
      const tx = block.tx[txIndex]
      const scan = envelopeIndexer.scan(tx)
      if (!scan.observations.length && !scan.diagnostics.length) continue
      candidates++
      for (const diagnostic of scan.diagnostics)
        debugTxs.push({ txid: tx.txid,
          error: `vin[${diagnostic.vin}] ${diagnostic.reason}: ${diagnostic.detail}`,
          witness_hex: diagnostic.witnessHex } as DebugTx)
      if (isIndexable(scan)) {
        // Index-all: every magic-bearing witness item (framed or malformed) is kept.
        // Missing RPC fields are a source-integrity failure: stop before marking
        // this Bitcoin height scanned.
        tacitTxs.push(captureRpcTx(tx, txIndex, block.nTx!))
      }
    }
    console.log(`[scan]  #${height} candidates=${candidates} tacit=${tacitTxs.length} debug=${debugTxs.length} in ${((Date.now() - tScan) / 1000).toFixed(2)}s`)

    if (!tacitTxs.length) return {
      height,
      hash: block.hash,
      previousblockhash: block.previousblockhash || null,
      time: block.time,
      merkleroot: block.merkleroot,
      version: block.version,
      bits: block.bits,
      nonce: block.nonce,
      tx_count: block.nTx ?? 0,
      tacit_count: 0,
      debug_count: debugTxs.length,
      txs: [],
      debug_txs: debugTxs,
      ...(writeDebug && debugTxs.length > 0 ? { rawRpcBlock: block } : {}),
    }

    return {
      height,
      hash: block.hash,
      previousblockhash: block.previousblockhash || null,
      time: block.time,
      merkleroot: block.merkleroot,
      version: block.version,
      bits: block.bits,
      nonce: block.nonce,
      tx_count: block.nTx ?? block.tx.length,
      tacit_count: tacitTxs.length,
      debug_count: debugTxs.length,
      txs: tacitTxs,
      debug_txs: debugTxs,
      allTxids: block.tx.map(t => t.txid),
      ...(writeDebug ? { rawRpcBlock: block } : {}),
    }
  } finally {
    active--
  }
}

const fromFlag = flagValue(argv, '--from')
const toFlag = flagValue(argv, '--to')
if (force && (!/^\d+$/.test(fromFlag ?? '') || !/^\d+$/.test(toFlag ?? '') ||
    !Number.isSafeInteger(Number(fromFlag)) || !Number.isSafeInteger(Number(toFlag)) ||
    Number(fromFlag) < START_HEIGHT || Number(toFlag) < Number(fromFlag))) {
  throw new Error('--force requires a valid bounded --from/--to range')
}
const start = fromFlag ? parseInt(fromFlag) : (positional[0] ? parseInt(positional[0]) : 0)
const tip = await rpc('getblockcount') as number
const end = toFlag ? parseInt(toFlag) : (positional[1] ? parseInt(positional[1]) : tip)

let resume = start
if (!start) {
  if (existsSync(resolve(OUT_DIR, 'index.json'))) {
    const idx = JSON.parse(readFileSync(resolve(OUT_DIR, 'index.json'), 'utf8')) as { blocks?: { height: number }[]; scanned_to?: number }
    if (typeof idx.scanned_to === 'number') {
      resume = idx.scanned_to + 1
      console.log(`Resume from #${resume} (tip: #${tip}, scanned: #${idx.scanned_to})`)
    } else {
      const heights = idx.blocks?.map(b => b.height) ?? []
      const lastProcessed = heights.length ? Math.max(...heights) : START_HEIGHT - 1
      resume = lastProcessed + 1
      console.log(`Resume from #${resume} (tip: #${tip}, last: #${lastProcessed})`)
    }
  } else {
    resume = START_HEIGHT
    console.log(`Starting from Tacit genesis height #${START_HEIGHT}`)
  }
}

// Reorg check: verify tip hash, walk back only on mismatch (runs before early-exit)
const idxFilePath = resolve(OUT_DIR, 'index.json')
if (existsSync(idxFilePath)) {
  const idx = JSON.parse(readFileSync(idxFilePath, 'utf8')) as IndexData
  if (idx.network !== undefined && idx.network !== config.bitcoinNetwork ||
      idx.network === undefined && config.bitcoinNetwork !== 'mainnet')
    throw new Error('Capture index network mismatch before reorg check')
  if (idx.blocks.length > 0 || typeof idx.scanned_to === 'number') {
    const reorgDepth = config.reorgDepth
    const checkHeight = typeof idx.scanned_to === 'number' ? idx.scanned_to : idx.blocks[idx.blocks.length - 1].height
    const checkHash = idx.last_hash || (idx.blocks.length ? idx.blocks[idx.blocks.length - 1].hash : '')
    if (!checkHash) {
      console.log(`[reorg] skip: no stored hash for #${checkHeight}, fetching…`)
      idx.last_hash = await rpc('getblockhash', [checkHeight]) as string
    }
    const checkFrom = Math.max(START_HEIGHT, checkHeight - reorgDepth + 1)
    if (checkFrom <= checkHeight) {
      const storedByHeight = new Map(idx.blocks.map(b => [b.height, b] as const))
      const tipHash = await rpc('getblockhash', [checkHeight]) as string

      if (tipHash !== checkHash) {
        console.log(`\n[reorg] #${checkHeight} hash mismatch — walking back`)
        let cutoff = checkHeight
        for (let h = checkHeight - 1; h >= checkFrom; h--) {
          const rpcHash = await rpc('getblockhash', [h]) as string
          const stored = storedByHeight.get(h)
          if (stored && stored.hash === rpcHash) {
            cutoff = h + 1
            break
          }
          cutoff = h
        }
        console.log(`[reorg] fork at #${cutoff - 1}, removing ${checkHeight - cutoff + 1} blocks from #${cutoff}`)

        const removed = idx.blocks.filter(b => b.height >= cutoff)

        // Clean tacit-blocks
        for (const rb of removed) {
          const fp = resolve(OUT_DIR, rb.file)
          if (existsSync(fp)) rmSync(fp)
        }

        // Clean dag-nodes
        const dagIdxPath = resolve(DAG_DIR, 'index.json')
        if (existsSync(dagIdxPath)) {
          const dagIdx = JSON.parse(readFileSync(dagIdxPath, 'utf8')) as { blocks: { height: number; file: string }[] }
          const dagRemoved = dagIdx.blocks.filter(b => b.height >= cutoff)
          for (const dr of dagRemoved) {
            const fp = resolve(DAG_DIR, dr.file)
            if (existsSync(fp)) rmSync(fp)
          }
          dagIdx.blocks = dagIdx.blocks.filter(b => b.height < cutoff)
          writeFileSync(dagIdxPath, JSON.stringify(dagIdx, null, 2) + '\n')
        }

        // Clean car blocks (per-day index structure)
        const carIdxPath = resolve(CAR_DIR, 'index.json')
        if (existsSync(carIdxPath)) {
          const carIdx = JSON.parse(readFileSync(carIdxPath, 'utf8')) as { days?: Record<string, string>; cars?: { btc_from: number; file: string }[] }
          if (carIdx.days) {
            const remaining: Record<string, string> = {}
            for (const [day, relPath] of Object.entries(carIdx.days)) {
              const dayIdxPath = resolve(CAR_DIR, relPath)
              if (existsSync(dayIdxPath)) {
                const dayIdx = JSON.parse(readFileSync(dayIdxPath, 'utf8')) as { cars: { height: number; file: string }[] }
                const kept = dayIdx.cars.filter(c => c.height < cutoff)
                const carRemoved = dayIdx.cars.filter(c => c.height >= cutoff)
                for (const cr of carRemoved) {
                  const fp = resolve(dirname(dayIdxPath), cr.file)
                  if (existsSync(fp)) rmSync(fp)
                }
                if (kept.length) {
                  dayIdx.cars = kept
                  writeFileSync(dayIdxPath, JSON.stringify(dayIdx, null, 2) + '\n')
                  remaining[day] = relPath
                } else {
                  rmSync(dayIdxPath)
                }
              }
            }
            carIdx.days = remaining
            writeFileSync(carIdxPath, JSON.stringify(carIdx, null, 2) + '\n')
          } else if (carIdx.cars) {
            const carRemoved = carIdx.cars.filter(c => c.btc_from >= cutoff)
            for (const cr of carRemoved) {
              const fp = resolve(DATA_ROOT, 'car', cr.file)
              if (existsSync(fp)) rmSync(fp)
            }
            carIdx.cars = carIdx.cars.filter(c => c.btc_from < cutoff)
            writeFileSync(carIdxPath, JSON.stringify(carIdx, null, 2) + '\n')
          }
        }

        // Clean car range/daily indices
        for (const sub of ['range', 'daily']) {
          const subIdx = resolve(DATA_ROOT, 'car', sub, 'index.json')
          if (existsSync(subIdx)) rmSync(subIdx)
        }

        idx.blocks = idx.blocks.filter(b => b.height < cutoff)
        idx.total_blocks = idx.blocks.length
        idx.total_envs = idx.blocks.reduce((s, b) => s + (b.tacit_count ?? 0), 0)
        idx.scanned_to = cutoff - 1
        idx.last_hash = cutoff > checkFrom ? (storedByHeight.get(cutoff - 1)?.hash) : undefined
        writeFileSync(idxFilePath, JSON.stringify(idx, null, 2) + '\n')
        if (resume > cutoff) resume = cutoff
        console.log(`[reorg] reset to #${cutoff}, removed ${removed.length} tacit blocks`)
      } else {
        console.log(`[reorg] #${checkHeight} hash ok (no reorg)`)
      }
    }
  }
}

if (resume > end) {
  console.log(`Already at tip (#${resume} > #${end}). Nothing to do.`)
  process.exit(0)
}

console.log(`\nFetching ${resume} → ${end} (${end - resume + 1} blocks, ${CONCURRENCY}x concurrency)\n`)
console.log(`[init] network=${config.bitcoinNetwork} out=${OUT_REL} force=${force}`)

const heights = Array.from({ length: end - resume + 1 }, (_, i) => resume + i)
let idx = 0, done = 0
const t0 = Date.now()
const seen = new Set<number>()
const processed = new Set<number>()

interface IndexData {
  network?: string
  blocks: { tacit_block: number; height: number; hash: string; time: number; tacit_count: number; file: string }[]
  total_envs: number
  range?: [number, number]
  total_blocks?: number
  scanned_to?: number
  last_hash?: string
}

function loadIndex(): IndexData {
  const f = resolve(OUT_DIR, 'index.json')
  if (!existsSync(f)) return { network: config.bitcoinNetwork, blocks: [], total_envs: 0 }
  const index = JSON.parse(readFileSync(f, 'utf8')) as IndexData
  if (index.network !== undefined && index.network !== config.bitcoinNetwork)
    throw new Error(`Capture network mismatch: ${index.network} != ${config.bitcoinNetwork}`)
  if (index.network === undefined && config.bitcoinNetwork !== 'mainnet')
    throw new Error('Unlabeled capture index cannot be reused for non-mainnet')
  return index
}

function saveIndex(idxData: IndexData): void {
  idxData.network = config.bitcoinNetwork
  idxData.blocks.sort((a, b) => a.height - b.height)
  for (let i = 0; i < idxData.blocks.length; i++) idxData.blocks[i].tacit_block = i
  const hs = idxData.blocks.map(b => b.height)
  idxData.range = hs.length ? [Math.min(...hs), Math.max(...hs)] : [0, 0]
  idxData.total_blocks = idxData.blocks.length
  idxData.total_envs = idxData.blocks.reduce((s, b) => s + (b.tacit_count ?? 0), 0)
  writeFileSync(resolve(OUT_DIR, 'index.json'), JSON.stringify(idxData, null, 2) + '\n')
}

let index = loadIndex()
if (force) {
  index.blocks = index.blocks.filter(b => b.height < resume || b.height > end)
}
for (const b of index.blocks) seen.add(b.height)
for (const b of index.blocks) processed.add(b.height)
// Mark all blocks up to scanned_to as seen so they are never re-fetched
if (typeof index.scanned_to === 'number') {
  const minScanned = Math.min(...(index.blocks.length ? index.blocks.map(b => b.height) : [index.scanned_to]))
  for (let h = minScanned; h <= index.scanned_to; h++) seen.add(h)
}
const completed = new Map<number, { result: FetchedBlock | null; error?: Error }>()
let nextCommit = resume
let firstFetchFailure: { height: number; error: Error } | null = null

function inferStage(error: string): string {
  if (error.includes('no witness') || error.includes('no envelope') || error.includes('bad magic') || error.includes('bad version')) return 'envelope'
  if (error.includes('payload') || error.includes('opcode') || error.includes('empty')) return 'payload'
  return 'script'
}

function saveDebug(r: FetchedBlock): void {
  if (!r.debug_count) return
  writeFileSync(resolve(DEBUG_DIR, `${r.height}-debug.json`), JSON.stringify({
    height: r.height,
    hash: r.hash,
    time: r.time,
    tx_count: r.tx_count,
    debug_count: r.debug_count,
    debug_txs: r.debug_txs.map(d => ({
      txid: d.txid,
      tx_index: (d as unknown as { tx_index?: number }).tx_index,
      error: d.error,
      stage: inferStage(d.error),
      witness_hex: d.witness_hex,
    })),
  }, null, 2) + '\n')
}

let prevBlockCid: CID | null = null

function commitReady(): void {
  while (!firstFetchFailure) {
    const next = nextFetchedBlock(completed, nextCommit)
    if (next.kind === 'waiting') return
    if (next.kind === 'failed') {
      firstFetchFailure = { height: nextCommit, error: next.error }
      console.error(`  #${nextCommit} FAILED: ${next.error.message}; stopping ordered commits`)
      return
    }
    const r = next.result
    completed.delete(nextCommit)
    processed.add(nextCommit)

    if (!r) {
      const rate = (done / ((Date.now() - t0) / 1000)).toFixed(1)
      console.log(`[skip]  #${nextCommit} already seen (${done}/${heights.length}) ${rate} blk/s`)
      nextCommit++
      continue
    }

    if (r.tacit_count === 0) {
      saveDebug(r)
      if (writeDebug && r.rawRpcBlock) {
        const rawDir = resolve(RAW_RPC_DIR, utcDay(r.time))
        mkdirSync(rawDir, { recursive: true })
        writeFileSync(resolve(rawDir, `rpc-${r.height}.json`), JSON.stringify(r.rawRpcBlock) + '\n')
      }
      const rate = (done / ((Date.now() - t0) / 1000)).toFixed(1)
      console.log(`[empty] #${nextCommit} no tacit txs (${done}/${heights.length}) ${rate} blk/s`)
      index.scanned_to = nextCommit
      index.last_hash = r.hash
      saveIndex(index)
      nextCommit++
      continue
    }

    const tacitBlock = index.blocks.length
    const day = utcDay(r.time)
    const fileName = tacitBlockFile(tacitBlock, nextCommit)
    const subdirPath = resolve(OUT_DIR, day)
    mkdirSync(subdirPath, { recursive: true })
    const { rawRpcBlock, ...filteredRecord } = r
    writeFileSync(resolve(subdirPath, fileName), JSON.stringify(filteredRecord, null, 2) + '\n')
    if (writeDebug && rawRpcBlock) {
      const rawDir = resolve(RAW_RPC_DIR, day)
      mkdirSync(rawDir, { recursive: true })
      writeFileSync(resolve(rawDir, `rpc-${nextCommit}.json`), JSON.stringify(rawRpcBlock) + '\n')
    }
    index.blocks.push({
      tacit_block: tacitBlock,
      height: nextCommit,
      hash: r.hash,
      time: r.time,
      tacit_count: r.tacit_count,
      file: `${day}/${fileName}`
    })
    seen.add(nextCommit)

    index.scanned_to = nextCommit
    index.last_hash = r.hash

    saveDebug(r)

    // ── Per-block DAG + CAR ──
    let dagCid = ''
    let processedBlock: ProcessedBlock | null = null
    if ((writeDag || writeCar) && r.tacit_count > 0) {
      processedBlock = processBlock({
        height: r.height,
        hash: r.hash,
        previousblockhash: r.previousblockhash || null,
        time: r.time,
        merkleroot: r.merkleroot,
        bits: r.bits,
        nonce: r.nonce,
        version: r.version,
        nTx: r.tx_count,
        tx: r.txs
      }, tacitBlock, prevBlockCid, {
        ...(r.allTxids ? { allBlockTxids: r.allTxids } : {}),
      })
      if (processedBlock) {
        prevBlockCid = processedBlock.blockCid
        dagCid = processedBlock.blockCid.toString()
      }
    }

    if (writeDag && processedBlock) {
      const dagFileName = `dag-tacit-${tacitBlock}-${nextCommit}.json`
      const dagSubdir = resolve(DAG_DIR, day)
      mkdirSync(dagSubdir, { recursive: true })
      const nodes: Record<string, unknown>[] = []
      for (const [key, entry] of processedBlock.cids) {
        const role = key === 'block' ? 'block' : key.startsWith('tx-') ? 'tx' : key.startsWith('witness-') ? 'witness-raw' : 'unknown'
        const node = 'node' in entry ? jsonNode(entry.node) : null
        nodes.push({ key, cid: entry.cid.toString(), bytes_hex: bytesToHex(entry.bytes), role, node })
      }
      writeFileSync(resolve(dagSubdir, dagFileName), JSON.stringify({
        v: 1, height: nextCommit, time: r.time, tacit_block: tacitBlock, tacit_tx_count: processedBlock.tacitTxCount,
        block: { cid: processedBlock.blockCid.toString(), bytes_hex: bytesToHex(processedBlock.blockBytes) },
        nodes
      }, null, 2) + '\n')
    }

    if (writeCar && processedBlock) {
      const carBytes = buildBlockCarFile(processedBlock)
      const carSubdir = resolve(CAR_DIR, day)
      mkdirSync(carSubdir, { recursive: true })
      const carFileName = `dag-tacit-${tacitBlock}-${nextCommit}.car`
      writeFileSync(resolve(carSubdir, carFileName), carBytes)
    }

    // Commit scan progress only after every requested artifact is built.
    // A failed DAG/CAR write must not make this height disappear on resume.
    saveIndex(index)
    const rate = (done / ((Date.now() - t0) / 1000)).toFixed(1)
    const parts = [`  #${nextCommit}  ${r.tacit_count} envs`]
    if (dagCid) parts.push(`dag=${dagCid.slice(0, 12)}…`)
    if (r.debug_count > 0 && writeDebug) parts.push(`dbg=${r.debug_count}`)
    parts.push(`${rate} blk/s`)
    console.log(parts.join('  '))
    nextCommit++
  }
}

let fetchSkipped = 0

await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (true) {
    if (firstFetchFailure) return
    const i = idx++
    if (i >= heights.length) return
    const h = heights[i]

    if (!force && seen.has(h)) {
      done++
      fetchSkipped++
      completed.set(h, { result: null })
      commitReady()
      continue
    }

    try {
      const r = await fetchBlock(h)
      done++
      completed.set(h, { result: r })
      commitReady()
    } catch (e) {
      done++
      completed.set(h, { result: null, error: e as Error })
      commitReady()
    }
  }
}))

if (firstFetchFailure) {
  const failure = firstFetchFailure as { height: number; error: Error }
  throw new Error(`Fetch stopped at #${failure.height}: ${failure.error.message}; later heights were not committed`)
}
saveIndex(index)
const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
if (fetchSkipped) console.log(`[skip]  ${fetchSkipped} blocks already indexed`)
console.log(`\nDone: ${index.total_blocks} blocks, ${index.total_envs} envs, ${elapsed}s`)
console.log(`Output: ${OUT_REL}`)
