import { DurableObject } from 'cloudflare:workers'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils'
import { EXPLORER_HTML } from './ui.ts'
import {
  bytesToHex,
  decodeArchiveCar,
  type BitcoinBlock,
  type Tx,
} from '../../src/index.ts'
import { checkAndHandleReorg, formatBitcoinTxRpc, getRpcUrls, indexNextBlock, ingestBlock, satsToBtc } from './ingest.ts'
import {
  decodeDagCborNode,
  findOwningBlockCid,
  handleIpfsRequest,
  readCarRange,
  resolveAndFormatTx,
  toJsonSafe,
} from './gateway.ts'

// Bindings, vars, and .dev.vars keys come from worker-configuration.d.ts (`wrangler types`);
// WorkerEnv adds the optional secrets that are intentionally absent from generated types.
export interface WorkerEnv extends Env {
  BITCOIN_RPC_URLS?: string // optional comma-separated RPC endpoints for round-robin + fallback
  BITCOIN_RPC_URL_MAINNET?: string
  BITCOIN_RPC_URL_SIGNET?: string
  BITCOIN_RPC_URL_TESTNET?: string
  BITCOIN_RPC_URL_TESTNET4?: string
  BITCOIN_RPC_URL_REGTEST?: string
  START_HEIGHT_MAINNET?: string
  START_HEIGHT_SIGNET?: string
  START_HEIGHT_TESTNET?: string
  START_HEIGHT_TESTNET4?: string
  START_HEIGHT_REGTEST?: string
  REORG_DEPTH?: string // shared-config alias for REORG_WINDOW
  BITCOIN_RPC_AUTH?: string
  ADMIN_TOKEN?: string
}

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const SHORT_CACHE = 'public, max-age=30, stale-while-revalidate=60'
const NEGATIVE_CACHE = 'public, max-age=10'
const CID_RE = /^b[a-z2-7]{7,220}$/
const HEX64_RE = /^[0-9a-f]{64}$/i
const PUBKEY_RE = /^[0-9a-f]{2,130}$/i

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
}

function jsonResponse(data: unknown, status = 200, cacheControl = SHORT_CACHE): Response {
  return Response.json(data, {
    status,
    headers: { ...CORS_HEADERS, 'cache-control': cacheControl },
  })
}

// nodejs_compat provides `process.env` at runtime; the generated workerd types do not declare it
declare global {
  var process: { env?: Record<string, string | undefined> } | undefined
}

const MAX_OFFSET = 10_000
const MAX_INGEST_BYTES = 32 * 1024 * 1024 // 32 MB (full verbosity=3 Bitcoin block JSON)

async function isAdminAuthorized(request: Request, env: WorkerEnv): Promise<boolean> {
  if (env.ADMIN_TOKEN) {
    // SHA-256 both sides so timingSafeEqual compares fixed-length digests regardless of input length
    const [provided, expected] = await Promise.all([
      crypto.subtle.digest('SHA-256', utf8ToBytes(request.headers.get('authorization') ?? '')),
      crypto.subtle.digest('SHA-256', utf8ToBytes(`Bearer ${env.ADMIN_TOKEN}`)),
    ])
    return crypto.subtle.timingSafeEqual(provided, expected)
  }
  return env.ALLOW_LOCAL_ADMIN === 'true'
}
/** Read a request body with a hard byte cap (content-length AND actual streamed bytes). */
async function readLimitedText(request: Request, maxBytes: number): Promise<string | null> {
  const contentLen = Number(request.headers.get('content-length') || '0')
  if (contentLen > maxBytes) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new TextDecoder().decode(concatBytes(...chunks))
}

const CATCHUP_DELAY_MS = 15_000  // 15s between blocks during downtime catchup (gentle on RPC & DO)
const IDLE_DELAY_MS = 300_000    // 5 min idle poll (BTC avg block time is 10 min)

/**
 * Single-writer Durable Object owning the Bitcoin sync & reorg loop.
 * Uses adaptive alarms (15s when behind tip, 5m when caught up) with
 * automatic at-least-once retries; revived by the 15-min Cron watchdog.
 */
export class SyncCoordinator extends DurableObject<WorkerEnv> {
  async ensureArmed(forceNow = false): Promise<{ armed: boolean; nextAlarm: number | null }> {
    const existing = await this.ctx.storage.getAlarm()
    if (existing !== null && !forceNow) return { armed: false, nextAlarm: existing }
    const next = Date.now() + 1_000
    await this.ctx.storage.setAlarm(next)
    return { armed: true, nextAlarm: next }
  }

  async alarm(): Promise<void> {
    if (!getRpcUrls(this.env).length) {
      console.warn('[sync] Bitcoin RPC is not configured (add BITCOIN_RPC_URL_<NETWORK>, BITCOIN_RPC_URLS, or BITCOIN_RPC_URL to cf-worker/.dev.vars for local dev) — skipping')
      await this.ctx.storage.setAlarm(Date.now() + IDLE_DELAY_MS)
      return
    }
    try {
      const windowSize = Number(this.env.REORG_WINDOW || this.env.REORG_DEPTH || '6')
      const maxBlocks = Number(this.env.MAX_BLOCKS_PER_TICK || '1')
      await checkAndHandleReorg(this.env, windowSize)

      let indexedAny = false
      for (let i = 0; i < maxBlocks; i++) {
        const res = await indexNextBlock(this.env)
        if (res.indexed === null) break
        indexedAny = true
        console.log(`[sync] indexed #${res.indexed} (tacitTxs=${res.tacitTxs})`)
      }

      await this.ctx.storage.setAlarm(Date.now() + (indexedAny ? CATCHUP_DELAY_MS : IDLE_DELAY_MS))
    } catch (err) {
      console.error('[sync] alarm failed:', err instanceof Error ? err.stack ?? err.message : String(err))
      await this.ctx.storage.setAlarm(Date.now() + CATCHUP_DELAY_MS)
    }
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: WorkerEnv): Promise<void> {
    const stub = env.SYNC_COORDINATOR.get(env.SYNC_COORDINATOR.idFromName('singleton'))
    const res = await stub.ensureArmed()
    if (res.armed) console.log(`[watchdog] re-armed SyncCoordinator alarm at ${res.nextAlarm}`)
  },

  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS })

    const url = new URL(request.url)
    const path = url.pathname

    // Cloudflare native rate limiting (120 req / 60s per IP) on public endpoints before touching D1/R2
    if (env.API_LIMITER && path !== '/health' && !(path.startsWith('/admin/') && await isAdminAuthorized(request, env))) {
      const ip = request.headers.get('cf-connecting-ip') ?? 'local'
      const { success } = await env.API_LIMITER.limit({ key: ip })
      if (!success) {
        return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
          status: 429,
          headers: { ...CORS_HEADERS, 'content-type': 'application/json', 'retry-after': '60' },
        })
      }
    }

    // Edge caching is handled natively by Workers Caching ("cache": {"enabled": true}):
    // Cache-Control TTLs and Vary: Accept on /v1/* + /ipfs/* responses are honored on both
    // workers.dev and custom domains, so no manual caches.default match/put is needed.

    let response: Response

    if (path === '/') {
      return new Response(EXPLORER_HTML, {
        headers: { ...CORS_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': SHORT_CACHE },
      })
    }

    if (path === '/health') {
      const [synced, latestBlock, stats] = await Promise.all([
        env.DB.prepare('SELECT height, hash FROM blocks ORDER BY height DESC LIMIT 1').first<{ height: number; hash: string }>(),
        env.DB.prepare('SELECT block_cid AS cid, height, hash, tx_count FROM blocks WHERE block_cid IS NOT NULL ORDER BY height DESC LIMIT 1').first(),
        env.DB.prepare('SELECT tacit_blocks AS blocks, txs, vouts, unspent_vouts FROM meta_stats WHERE id = 1').first(),
      ])
      return jsonResponse({ ok: true, network: env.BITCOIN_NETWORK, syncedHeight: synced?.height ?? null, latestBlock, stats: stats ?? { blocks: 0, txs: 0, vouts: 0, unspent_vouts: 0 } }, 200, 'no-store')
    }

    if (path === '/v1/latest') {
      const [synced, latestBlock, stats] = await Promise.all([
        env.DB.prepare('SELECT height, hash, time FROM blocks ORDER BY height DESC LIMIT 1').first<{ height: number; hash: string; time: number }>(),
        env.DB.prepare('SELECT block_cid AS cid, height, hash, time, tx_count FROM blocks WHERE block_cid IS NOT NULL ORDER BY height DESC LIMIT 1').first(),
        env.DB.prepare('SELECT tacit_blocks AS blocks, txs, vouts, unspent_vouts FROM meta_stats WHERE id = 1').first(),
      ])
      response = jsonResponse({ network: env.BITCOIN_NETWORK, syncedHeight: synced?.height ?? null, latestBlock, stats: stats ?? { blocks: 0, txs: 0, vouts: 0, unspent_vouts: 0 } })
    } else if (path === '/v1/txs') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || '20'), 1), 100)
      const offset = Math.min(Math.max(Number(url.searchParams.get('offset') || '0'), 0), MAX_OFFSET)
      const beforeHeight = url.searchParams.get('beforeHeight')
      const totalRow = await env.DB.prepare('SELECT txs AS total FROM meta_stats WHERE id = 1').first<{ total: number }>()
      const total = totalRow?.total ?? 0
      const { results } = beforeHeight !== null && /^\d+$/.test(beforeHeight)
        ? await env.DB.prepare('SELECT txid, height, tx_index, fee, tx_cid FROM txs WHERE height < ? ORDER BY height DESC, tx_index DESC LIMIT ?').bind(Number(beforeHeight), limit).all<{ txid: string; height: number; tx_index: number; fee: number | null; tx_cid: string }>()
        : await env.DB.prepare('SELECT txid, height, tx_index, fee, tx_cid FROM txs ORDER BY height DESC, tx_index DESC LIMIT ? OFFSET ?').bind(limit, offset).all<{ txid: string; height: number; tx_index: number; fee: number | null; tx_cid: string }>()
      response = jsonResponse({
        total,
        limit,
        offset,
        hasMore: offset + results.length < total,
        txs: results.map(t => ({ cid: t.tx_cid, txid: t.txid, height: t.height, tx_index: t.tx_index, ...(t.fee !== null ? { fee: satsToBtc(t.fee) } : {}) })),
      })
    } else if (path.startsWith('/v1/search/')) {
      const q = decodeURIComponent(path.slice('/v1/search/'.length)).trim()
      if (!q || q.length > 130) return jsonResponse({ error: 'Invalid search query' }, 400, NEGATIVE_CACHE)
      if (/^\d+$/.test(q)) {
        const block = await env.DB.prepare('SELECT block_cid AS cid, height, hash, tx_count FROM blocks WHERE height = ? AND block_cid IS NOT NULL').bind(Number(q)).first()
        response = block ? jsonResponse({ kind: 'block', result: block }) : jsonResponse({ error: 'Not found' }, 404, NEGATIVE_CACHE)
      } else if (HEX64_RE.test(q)) {
        const [block, tx] = await Promise.all([
          env.DB.prepare('SELECT block_cid AS cid, height, hash, tx_count FROM blocks WHERE hash = ? AND block_cid IS NOT NULL').bind(q).first(),
          env.DB.prepare('SELECT tx_cid AS cid, txid, height, tx_index FROM txs WHERE txid = ?').bind(q).first(),
        ])
        response = block
          ? jsonResponse({ kind: 'block', result: block })
          : tx
            ? jsonResponse({ kind: 'tx', result: tx })
            : jsonResponse({ error: 'Not found' }, 404, NEGATIVE_CACHE)
      } else if (CID_RE.test(q)) {
        const blockCid = await findOwningBlockCid(env, q)
        response = blockCid
          ? jsonResponse({ kind: 'cid', cid: q, blockCid, url: `/ipfs/${q}`, carUrl: `/ipfs/${blockCid}?format=car` })
          : jsonResponse({ error: 'Not found' }, 404, NEGATIVE_CACHE)
      } else if (PUBKEY_RE.test(q)) {
        const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM vouts WHERE pubkey = ?').bind(q).first<{ count: number }>()
        response = row && row.count > 0
          ? jsonResponse({ kind: 'address', pubkey: q, voutCount: row.count })
          : jsonResponse({ error: 'Not found' }, 404, NEGATIVE_CACHE)
      } else {
        return jsonResponse({ error: 'Unsupported search format' }, 400, NEGATIVE_CACHE)
      }
    } else if (path === '/v1/blocks') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || '20'), 1), 100)
      const offset = Math.min(Math.max(Number(url.searchParams.get('offset') || '0'), 0), MAX_OFFSET)
      const beforeHeight = url.searchParams.get('beforeHeight')
      const totalRow = await env.DB.prepare('SELECT tacit_blocks AS total FROM meta_stats WHERE id = 1').first<{ total: number }>()
      const total = totalRow?.total ?? 0
      const { results } = beforeHeight !== null && /^\d+$/.test(beforeHeight)
        ? await env.DB.prepare('SELECT height, hash, prev_hash AS previousblockhash, time, tacit_index, tx_count, block_cid FROM blocks WHERE block_cid IS NOT NULL AND height < ? ORDER BY height DESC LIMIT ?').bind(Number(beforeHeight), limit).all<{ height: number; hash: string; previousblockhash: string | null; time: number; tacit_index: number; tx_count: number; block_cid: string }>()
        : await env.DB.prepare('SELECT height, hash, prev_hash AS previousblockhash, time, tacit_index, tx_count, block_cid FROM blocks WHERE block_cid IS NOT NULL ORDER BY height DESC LIMIT ? OFFSET ?').bind(limit, offset).all<{ height: number; hash: string; previousblockhash: string | null; time: number; tacit_index: number; tx_count: number; block_cid: string }>()
      const nextCursor = results.length ? results[results.length - 1].height : null
      response = jsonResponse({
        total,
        limit,
        offset,
        hasMore: offset + results.length < total,
        nextCursor,
        blocks: results.map(b => ({ cid: b.block_cid, block: b.tacit_index, height: b.height, hash: b.hash, previousblockhash: b.previousblockhash, time: b.time, tx_count: b.tx_count })),
      })
    } else if (/^\/v1\/block\/[^/]+\/txs(?:\/\d+)?$/.test(path)) {
      const parts = path.slice('/v1/block/'.length).split('/')
      const param = parts[0]
      const startIndex = parts[2] !== undefined ? Number(parts[2]) : Math.min(Math.max(Number(url.searchParams.get('offset') || '0'), 0), MAX_OFFSET)
      const isHeight = /^\d+$/.test(param)
      const isHash = HEX64_RE.test(param)
      if (!isHeight && !isHash && !CID_RE.test(param)) return jsonResponse({ error: 'Invalid height, hash, or CID' }, 400, NEGATIVE_CACHE)
      const block = await env.DB.prepare(
        isHeight
          ? 'SELECT height, block_cid, tx_count FROM blocks WHERE height = ? AND block_cid IS NOT NULL'
          : isHash
            ? 'SELECT height, block_cid, tx_count FROM blocks WHERE hash = ? AND block_cid IS NOT NULL'
            : 'SELECT height, block_cid, tx_count FROM blocks WHERE block_cid = ?',
      ).bind(isHeight ? Number(param) : param).first<{ height: number; block_cid: string; tx_count: number }>()
      if (!block) return jsonResponse({ error: 'Block not found' }, 404, NEGATIVE_CACHE)
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || '25'), 1), 25)
      if (block.tx_count > 25) {
        // Large block: O(1) per-tx byte-range reads (~2 KB each) instead of downloading a multi-MB CAR
        const { results: pageRows } = await env.DB.prepare(
          'SELECT tx_cid, car_offset, car_len FROM txs WHERE height = ? ORDER BY tx_index LIMIT ? OFFSET ?',
        ).bind(block.height, limit, startIndex).all<{ tx_cid: string; car_offset: number; car_len: number }>()
        const txs = (await Promise.all(
          pageRows.map(async r => {
            const txBytes = await readCarRange(env, block.block_cid, r.car_offset, r.car_len)
            if (!txBytes) return null
            return resolveAndFormatTx(env, decodeDagCborNode(txBytes, r.tx_cid) as Tx)
          }),
        )).filter(Boolean)
        response = jsonResponse({ height: block.height, total: block.tx_count, limit, offset: startIndex, hasMore: startIndex + txs.length < block.tx_count, tx: txs })
      } else {
        const carObj = await env.CARS.get(`cars/${block.block_cid}.car`)
        if (!carObj) return jsonResponse({ error: 'Block archive not found in R2' }, 404, NEGATIVE_CACHE)
        const archived = await decodeArchiveCar(new Uint8Array(await carObj.arrayBuffer()))
        const total = archived.txs.length
        const txs = archived.txs.slice(startIndex, startIndex + limit).map(formatBitcoinTxRpc)
        response = jsonResponse({ height: block.height, total, limit, offset: startIndex, hasMore: startIndex + txs.length < total, tx: txs })
      }
    } else if (path.startsWith('/v1/block/')) {
      const param = path.slice('/v1/block/'.length)
      const isHeight = /^\d+$/.test(param)
      const isHash = HEX64_RE.test(param)
      if (!isHeight && !isHash && !CID_RE.test(param)) return jsonResponse({ error: 'Invalid height, hash, or CID' }, 400, NEGATIVE_CACHE)
      const sql = isHeight
        ? 'SELECT height, hash, prev_hash, time, tacit_index, block_cid, tx_count FROM blocks WHERE height = ? AND block_cid IS NOT NULL'
        : isHash
          ? 'SELECT height, hash, prev_hash, time, tacit_index, block_cid, tx_count FROM blocks WHERE hash = ? AND block_cid IS NOT NULL'
          : 'SELECT height, hash, prev_hash, time, tacit_index, block_cid, tx_count FROM blocks WHERE block_cid = ?'
      const row = await env.DB.prepare(sql).bind(isHeight ? Number(param) : param).first<{ height: number; hash: string; prev_hash: string | null; time: number; tacit_index: number; block_cid: string; tx_count: number }>()
      if (!row) return jsonResponse({ error: 'Block not found' }, 404, NEGATIVE_CACHE)
      if (row.tx_count > 250) {
        return jsonResponse({
          error: 'Block has too many Tacit txs for inline JSON; use /v1/block/:id/txs or /ipfs/:cid?format=car',
          height: row.height,
          cid: row.block_cid,
          tx_count: row.tx_count,
        }, 413, NEGATIVE_CACHE)
      }
      // Single R2 read + single-pass decodeArchiveCar keeps subrequests at O(1) even for 100+ tx blocks
      const carObj = await env.CARS.get(`cars/${row.block_cid}.car`)
      const archived = carObj ? await decodeArchiveCar(new Uint8Array(await carObj.arrayBuffer())) : null
      const header = archived?.header
      response = jsonResponse({
        cid: row.block_cid,
        block: row.tacit_index,
        hash: row.hash,
        height: row.height,
        ...(header ? {
          version: header.version,
          merkleroot: bytesToHex(header.merkle),
          nonce: header.nonce,
          bits: bytesToHex(header.bits),
        } : {}),
        time: row.time,
        previousblockhash: row.prev_hash,
        nTx: header?.nTx ?? row.tx_count,
        tx: archived ? archived.txs.map(formatBitcoinTxRpc) : [],
      })
    } else if (path.startsWith('/v1/tx/') && path.endsWith('/outspends')) {
      const param = path.slice('/v1/tx/'.length, -'/outspends'.length)
      const isCid = CID_RE.test(param)
      if (!isCid && !HEX64_RE.test(param)) return jsonResponse({ error: 'Invalid txid or CID' }, 400, NEGATIVE_CACHE)
      const tx = await env.DB.prepare(isCid ? 'SELECT txid FROM txs WHERE tx_cid = ?' : 'SELECT txid FROM txs WHERE txid = ?').bind(param).first<{ txid: string }>()
      if (!tx) return jsonResponse({ error: 'Tx not found' }, 404, NEGATIVE_CACHE)
      const { results } = await env.DB.prepare('SELECT n, spent_by_txid FROM vouts WHERE txid = ? ORDER BY n').bind(tx.txid).all<{ n: number; spent_by_txid: string | null }>()
      response = jsonResponse(results.map(r => (r.spent_by_txid ? { spent: true, txid: r.spent_by_txid } : { spent: false })))
    } else if (path.startsWith('/v1/tx/') && (path.endsWith('/hex') || path.endsWith('/merkle-proof'))) {
      const isProof = path.endsWith('/merkle-proof')
      const param = path.slice('/v1/tx/'.length, isProof ? -'/merkle-proof'.length : -'/hex'.length)
      const isCid = CID_RE.test(param)
      if (!isCid && !HEX64_RE.test(param)) return jsonResponse({ error: 'Invalid txid or CID' }, 400, NEGATIVE_CACHE)
      const tx = await env.DB.prepare(
        isCid
          ? 'SELECT t.txid, t.height, t.tx_index, t.tx_cid, t.block_cid, t.car_offset, t.car_len, b.car_offset AS blk_offset, b.car_len AS blk_len FROM txs t JOIN blocks b ON b.height = t.height WHERE t.tx_cid = ?'
          : 'SELECT t.txid, t.height, t.tx_index, t.tx_cid, t.block_cid, t.car_offset, t.car_len, b.car_offset AS blk_offset, b.car_len AS blk_len FROM txs t JOIN blocks b ON b.height = t.height WHERE t.txid = ?',
      ).bind(param).first<{ txid: string; height: number; tx_index: number; tx_cid: string; block_cid: string; car_offset: number; car_len: number; blk_offset: number | null; blk_len: number | null }>()
      if (!tx) return jsonResponse({ error: 'Tx not found' }, 404, NEGATIVE_CACHE)
      const txBytes = await readCarRange(env, tx.block_cid, tx.car_offset, tx.car_len)
      if (!txBytes) return jsonResponse({ error: 'Tx slice not found in R2' }, 404, NEGATIVE_CACHE)
      const txNode = decodeDagCborNode(txBytes, tx.tx_cid) as Tx
      if (isProof) {
        const blkBytes = tx.blk_offset !== null && tx.blk_len !== null
          ? await readCarRange(env, tx.block_cid, tx.blk_offset, tx.blk_len)
          : null
        const blkNode = blkBytes ? (decodeDagCborNode(blkBytes, tx.block_cid) as { header?: unknown }) : null
        response = jsonResponse({
          block_height: tx.height,
          merkle: txNode.merkleProof ? txNode.merkleProof.map(bytesToHex) : [],
          pos: tx.tx_index,
          header: blkNode?.header ? toJsonSafe(blkNode.header) : null,
        }, 200, IMMUTABLE_CACHE)
      } else {
        const formatted = await resolveAndFormatTx(env, txNode)
        response = new Response(String(formatted.hex ?? ''), {
          headers: { ...CORS_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': IMMUTABLE_CACHE },
        })
      }
    } else if (path.startsWith('/v1/tx/')) {
      const param = path.slice('/v1/tx/'.length)
      const isCid = CID_RE.test(param)
      if (!isCid && !HEX64_RE.test(param)) return jsonResponse({ error: 'Invalid txid or CID' }, 400, NEGATIVE_CACHE)
      const tx = await env.DB.prepare(
        isCid
          ? 'SELECT t.txid, t.height, t.tx_cid, t.block_cid, t.car_offset, t.car_len, b.hash AS block_hash FROM txs t JOIN blocks b ON b.height = t.height WHERE t.tx_cid = ?'
          : 'SELECT t.txid, t.height, t.tx_cid, t.block_cid, t.car_offset, t.car_len, b.hash AS block_hash FROM txs t JOIN blocks b ON b.height = t.height WHERE t.txid = ?',
      ).bind(param).first<{ txid: string; height: number; tx_cid: string; block_cid: string; car_offset: number; car_len: number; block_hash: string }>()
      if (!tx) return jsonResponse({ error: 'Tx not found' }, 404, NEGATIVE_CACHE)
      const txBytes = await readCarRange(env, tx.block_cid, tx.car_offset, tx.car_len)
      if (!txBytes) return jsonResponse({ error: 'Tx slice not found in R2' }, 404, NEGATIVE_CACHE)
      const txNode = decodeDagCborNode(txBytes, tx.tx_cid) as Tx
      response = jsonResponse({ cid: tx.tx_cid, blockhash: tx.block_hash, ...(await resolveAndFormatTx(env, txNode)) })
    } else if (path.startsWith('/v1/utxo/')) {
      const [txid, nStr] = path.slice('/v1/utxo/'.length).split('/')
      const n = Number(nStr)
      if (!txid || !HEX64_RE.test(txid) || !Number.isInteger(n) || n < 0) return jsonResponse({ error: 'Expected /v1/utxo/:txid/:vout' }, 400, NEGATIVE_CACHE)
      const vout = await env.DB.prepare(
        `SELECT v.txid, v.n AS vout, v.height, v.pubkey, v.value, v.spent_by_txid FROM vouts v WHERE v.txid = ? AND v.n = ?`,
      ).bind(txid, n).first<{ txid: string; vout: number; height: number; pubkey: string; value: number; spent_by_txid: string | null }>()
      if (!vout) return jsonResponse({ error: 'UTXO not found' }, 404, NEGATIVE_CACHE)
      response = jsonResponse({
        txid: vout.txid,
        vout: vout.vout,
        height: vout.height,
        value: satsToBtc(vout.value),
        scriptPubKey: { hex: vout.pubkey },
        spent: vout.spent_by_txid !== null,
        ...(vout.spent_by_txid ? { spent_by_txid: vout.spent_by_txid } : {}),
      })
    } else if (path.startsWith('/v1/address/')) {
      const pubkey = path.slice('/v1/address/'.length)
      if (!PUBKEY_RE.test(pubkey)) return jsonResponse({ error: 'Invalid pubkey hex' }, 400, NEGATIVE_CACHE)
      const unspentOnly = url.searchParams.get('unspentOnly') === 'true'
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || '100'), 1), 200)
      const sql = unspentOnly
        ? `SELECT txid, n AS vout, height, value, spent_by_txid FROM vouts WHERE pubkey = ? AND spent_by_txid IS NULL ORDER BY height DESC, n LIMIT ?`
        : `SELECT txid, n AS vout, height, value, spent_by_txid FROM vouts WHERE pubkey = ? ORDER BY height DESC, n LIMIT ?`
      const { results: vouts } = await env.DB.prepare(sql).bind(pubkey, limit).all<{ txid: string; vout: number; height: number; value: number; spent_by_txid: string | null }>()
      response = jsonResponse(vouts.map(v => ({
        txid: v.txid,
        vout: v.vout,
        height: v.height,
        value: satsToBtc(v.value),
        spent: v.spent_by_txid !== null,
      })))
    } else if (path.startsWith('/ipfs/') || path.startsWith('/v1/cid/')) {
      response = await handleIpfsRequest(request, env, url)
    } else if (path === '/admin/notify' && request.method === 'POST') {
      if (!await isAdminAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, 'no-store')
      const stub = env.SYNC_COORDINATOR.get(env.SYNC_COORDINATOR.idFromName('singleton'))
      const res = await stub.ensureArmed(true)
      return jsonResponse({ ok: true, ...res }, 200, 'no-store')
    } else if (path === '/admin/ingest' && request.method === 'POST') {
      if (!await isAdminAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, 'no-store')
      const text = await readLimitedText(request, MAX_INGEST_BYTES)
      if (text === null) return jsonResponse({ error: 'Payload too large' }, 413, 'no-store')
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch {
        return jsonResponse({ error: 'Invalid JSON body' }, 400, 'no-store')
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return jsonResponse({ error: 'Invalid ingest payload' }, 400, 'no-store')
      }
      const wrapped = 'block' in payload
      const block = (wrapped ? (payload as { block: unknown }).block : payload) as BitcoinBlock
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        return jsonResponse({ error: 'Invalid ingest block' }, 400, 'no-store')
      }
      const allTxids = wrapped ? (payload as { allTxids?: string[] }).allTxids : undefined
      try {
        const result = await ingestBlock(env, block, allTxids)
        return jsonResponse({ ok: true, ...result }, 200, 'no-store')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('strict source') || msg.includes('Missing') ||
            msg.includes('Incomplete or mismatched') || msg.includes('Invalid Bitcoin') ||
            msg.includes('allBlockTxids') || msg.includes('Non-increasing')) {
          return jsonResponse({ error: msg }, 400, 'no-store')
        }
        throw err
      }
    } else {
      return jsonResponse({
        service: 'dag-tacit-worker',
        version: 'v1',
        endpoints: [
          'GET /',
          'GET /health',
          'GET /v1/latest',
          'GET /v1/blocks?limit=20&offset=0&beforeHeight=...',
          'GET /v1/block/:heightOrHashOrCid',
          'GET /v1/block/:heightOrHashOrCid/txs',
          'GET /v1/txs?limit=20&offset=0&beforeHeight=...',
          'GET /v1/tx/:txidOrCid',
          'GET /v1/tx/:txidOrCid/hex',
          'GET /v1/tx/:txidOrCid/merkle-proof',
          'GET /v1/tx/:txidOrCid/outspends',
          'GET /v1/utxo/:txid/:vout',
          'GET /v1/address/:pubkey?unspentOnly=false&limit=100',
          'GET /ipfs/:cidv1[?resolve=true|format=car|format=dag-cbor]',
          'GET /v1/search/:query',
          'POST /admin/ingest',
          'POST /admin/notify',
        ],
      })
    }

    return response
  },
} satisfies ExportedHandler<WorkerEnv>
