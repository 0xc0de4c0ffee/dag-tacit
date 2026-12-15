#!/usr/bin/env bun
/**
 * Local backfill script: prefetches Bitcoin blocks concurrently using
 * `getblock(hash, 2)` + selective prevout fetch (only for magic-bearing Tacit txs),
 * ingests in strict height order into local `wrangler dev --local` (D1 + R2),
 * and verifies wallet & validator data formats.
 *
 * Usage:
 *   bun cf-worker/scripts/backfill-local.ts --from 948242 --count 100 --concurrency 4
 *   bun cf-worker/scripts/backfill-local.ts --from-dir ../out/mainnet-1000 --from 948242 --count 100
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadConfig, txHasTacitEnvelopeStart, type BitcoinBlock } from '../../src/index.ts'
import { loadDotEnv } from '../../scripts/utils.ts'

const rootDir = resolve(import.meta.dir, '../..')
loadDotEnv(rootDir)
const config = loadConfig()

const args = process.argv.slice(2)
const flag = (name: string, fallback: string): string => {
  const idx = args.indexOf(name)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
}
const resume = args.includes('--resume')
const explicitFrom = args.includes('--from')
let fromHeight = Number(flag('--from', String(config.startHeight)))
const count = Number(flag('--count', '100'))
const concurrency = Math.max(1, Math.min(Number(flag('--concurrency', '4')), 16))
const workerUrl = flag('--url', 'http://127.0.0.1:8787')
const adminToken = flag('--token', process.env.ADMIN_TOKEN ?? '')

if (resume && !explicitFrom) {
  const latestRes = await fetch(`${workerUrl}/v1/latest`)
  if (latestRes.ok) {
    const latest = (await latestRes.json()) as { syncedHeight?: number | null }
    if (typeof latest.syncedHeight === 'number') {
      fromHeight = latest.syncedHeight + 1
      console.log(`[resume] continuing from height ${fromHeight} (current syncedHeight: ${latest.syncedHeight})`)
    }
  }
}

const networkRpcKey = `BITCOIN_RPC_URL_${config.bitcoinNetwork.toUpperCase()}`
const rpcUrls = (process.env[networkRpcKey] || process.env.BITCOIN_RPC_URLS || config.bitcoinRpcUrl || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)
let rpcCursor = 0

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  if (!rpcUrls.length) throw new Error('BITCOIN_RPC_URL_<NETWORK>, BITCOIN_RPC_URL, or BITCOIN_RPC_URLS not set')
  const start = rpcCursor++ % rpcUrls.length
  let lastErr: unknown
  for (let attempt = 0; attempt < Math.max(3, rpcUrls.length * 2); attempt++) {
    const url = rpcUrls[(start + attempt) % rpcUrls.length]
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`)
      const json = (await res.json()) as { result?: T; error?: { message: string } }
      if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`)
      return json.result as T
    } catch (err) {
      lastErr = err
      await Bun.sleep(500 * (attempt + 1))
    }
  }
  throw lastErr
}

const headers: Record<string, string> = { 'content-type': 'application/json' }
if (adminToken) headers.authorization = `Bearer ${adminToken}`

const saveDir = flag('--save-dir', '')
const fromDir = flag('--from-dir', '')
if (saveDir) mkdirSync(resolve(saveDir), { recursive: true })

interface FetchedBlock {
  height: number
  source: 'cache' | 'fixture' | 'rpc-verbosity-2' | 'rpc-verbosity-3'
  fetchMs: number
  rawTxCount: number
  tacitTxCount: number
  payload: { block: Record<string, unknown>; allTxids?: string[] }
}

const txHasMagic = (tx: BitcoinBlock['tx'][number]): boolean => txHasTacitEnvelopeStart(tx)

const buildIngestPayload = (rawBlock: BitcoinBlock): { tacitTxCount: number; payload: { block: Record<string, unknown>; allTxids?: string[] } } => {
  const rawTxs = rawBlock.tx ?? []
  const tacitTxs: Record<string, unknown>[] = []
  for (let idx = 0; idx < rawTxs.length; idx++) {
    if (txHasMagic(rawTxs[idx])) {
      tacitTxs.push({ ...(rawTxs[idx] as unknown as Record<string, unknown>), tx_index: idx })
    }
  }
  const allTxids = rawTxs.length > 0 ? rawTxs.map(t => t.txid) : undefined
  return {
    tacitTxCount: tacitTxs.length,
    payload: {
      block: { ...(rawBlock as unknown as Record<string, unknown>), tx: tacitTxs },
      allTxids,
    },
  }
}

async function fetchBlock(i: number): Promise<FetchedBlock> {
  const height = fromHeight + i
  const ft0 = performance.now()
  if (fromDir) {
    const cached = resolve(fromDir, `block-${height}.json`)
    if (existsSync(cached)) {
      const rawBlock = JSON.parse(readFileSync(cached, 'utf8')) as BitcoinBlock
      const { tacitTxCount, payload } = buildIngestPayload(rawBlock)
      const fetchMs = performance.now() - ft0
      console.log(`[fetch #${height}] cache ${fetchMs.toFixed(0)}ms (${rawBlock.tx?.length ?? 0} txs, ${tacitTxCount} magic)`)
      return { height, source: 'cache', fetchMs, rawTxCount: rawBlock.tx?.length ?? 0, tacitTxCount, payload }
    }
  }
  if (!rpcUrls.length) throw new Error('BITCOIN_RPC_URL_<NETWORK>, BITCOIN_RPC_URL, or BITCOIN_RPC_URLS not set in .env (or pass --from-dir with captured verbosity-3 blocks)')
  const hash = await rpc<string>('getblockhash', [height])
  // Verbosity 2 scan -> upgrade to verbosity 3 ONLY when Tacit magic is present
  // (guarantees 100% identical CIDv1 roots with CLI archives & handles dense mint blocks in 1 RPC call)
  let block = await rpc<BitcoinBlock>('getblock', [hash, 2])
  let source: 'rpc-verbosity-2' | 'rpc-verbosity-3' = 'rpc-verbosity-2'
  if (block.tx.some(txHasMagic)) {
    block = await rpc<BitcoinBlock>('getblock', [hash, 3])
    source = 'rpc-verbosity-3'
  }
  if (saveDir) {
    writeFileSync(resolve(saveDir, `block-${height}.json`), JSON.stringify(block))
  }
  const { tacitTxCount, payload } = buildIngestPayload(block)
  const fetchMs = performance.now() - ft0
  console.log(`[fetch #${height}] ${source} ${fetchMs.toFixed(0)}ms (${block.tx.length} txs, ${tacitTxCount} magic)`)
  return { height, source, fetchMs, rawTxCount: block.tx.length, tacitTxCount, payload }
}

const formatEta = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const s = ms / 1000
  return s < 60 ? `${s.toFixed(1)}s` : `${(s / 60).toFixed(1)}m`
}

let tacitBlocks = 0
let totalTacitTxs = 0
let lastBlockCid: string | null = null
let lastTacitHeight = fromHeight
const t0 = performance.now()

// Streaming concurrent prefetch window of size `concurrency` + strict height-order ingest
const pending = new Map<number, Promise<FetchedBlock>>()
for (let k = 0; k < Math.min(concurrency, count); k++) {
  pending.set(k, fetchBlock(k))
}

for (let i = 0; i < count; i++) {
  const nextPrefetch = i + concurrency
  if (nextPrefetch < count) {
    pending.set(nextPrefetch, fetchBlock(nextPrefetch))
  }
  const fetched = await pending.get(i)!
  pending.delete(i)

  const height = fetched.height
  const postT0 = performance.now()
  const payloadJson = JSON.stringify(fetched.payload)
  let res: Response | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(`${workerUrl}/admin/ingest`, {
        method: 'POST',
        headers,
        body: payloadJson,
      })
      if (res.status !== 502 && res.status !== 503 && res.status !== 504) break
      console.warn(`[ingest #${height}] transient HTTP ${res.status} (attempt ${attempt + 1}/3), retrying...`)
    } catch (err) {
      if (attempt === 2) throw err
      console.warn(`[ingest #${height}] transient fetch error (attempt ${attempt + 1}/3), retrying...`)
    }
    await Bun.sleep(1000 * (attempt + 1))
  }
  if (!res || !res.ok) throw new Error(`Ingest #${height} failed: HTTP ${res?.status ?? 'ERR'} ${res ? await res.text() : ''}`)
  const body = (await res.json()) as {
    blockCid: string | null
    tacitTxs: number
    carBytes?: number
    ingestMs?: number
    dagMs?: number
    r2Ms?: number
    dbMs?: number
  }
  const roundtripMs = performance.now() - postT0
  if (body.blockCid) {
    tacitBlocks++
    totalTacitTxs += body.tacitTxs
    lastBlockCid = body.blockCid
    lastTacitHeight = height
  }
  const done = i + 1
  const elapsedMs = performance.now() - t0
  const avgMs = elapsedMs / done
  const eta = formatEta(avgMs * (count - done))
  const carInfo = body.blockCid ? ` | car=${((body.carBytes ?? 0) / 1024).toFixed(1)}KB` : ''
  const splitInfo = body.dagMs !== undefined ? ` (dag=${body.dagMs} r2=${body.r2Ms} db=${body.dbMs})` : ''
  console.log(
    `[ingest #${height}] ${done}/${count} | ${body.tacitTxs} tacit${carInfo} | worker=${body.ingestMs ?? roundtripMs.toFixed(0)}ms${splitInfo} http=${roundtripMs.toFixed(0)}ms | avg=${avgMs.toFixed(0)}ms/blk | eta=${eta}`,
  )
}

const elapsedMs = performance.now() - t0
console.log(
  `[backfill] ${count} blocks (${fromHeight}..${fromHeight + count - 1}) in ${elapsedMs.toFixed(0)}ms ` +
  `(${(elapsedMs / count).toFixed(1)} ms/block, concurrency=${concurrency}) | tacitBlocks=${tacitBlocks} tacitTxs=${totalTacitTxs}`,
)

if (lastBlockCid) {
  const cidRes = await fetch(`${workerUrl}/ipfs/${lastBlockCid}`)
  if (!cidRes.ok) throw new Error(`CID fetch failed: ${cidRes.status}`)
  const blkCborJson = (await cidRes.json()) as { height: number; tx: number }
  const blkRes = await fetch(`${workerUrl}/v1/block/${lastTacitHeight}`)
  const blkJson = (await blkRes.json()) as { height: number; hash: string; tx: { txid: string; vout: { value: number; scriptPubKey: { hex: string } }[] }[] }
  const tx0 = blkJson.tx[0]
  const utxoRes = await fetch(`${workerUrl}/v1/utxo/${tx0.txid}/0`)
  const utxoJson = (await utxoRes.json()) as { value: number; scriptPubKey: { hex: string } }
  console.log('[verify] Wallet & validator contract OK:', {
    height: blkJson.height,
    blockCid: lastBlockCid,
    cborTxCount: blkCborJson.tx,
    txCount: blkJson.tx.length,
    sampleUtxo: { pubkey: utxoJson.scriptPubKey.hex.slice(0, 16) + '…', valueBtc: utxoJson.value },
  })
}
