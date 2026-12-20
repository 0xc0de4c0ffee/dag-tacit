import { CID } from 'multiformats/cid'
import {
  DagTacitGenerator,
  NETWORK_INIT_HEIGHTS,
  bytesToHex,
  indexCarOffsets,
  nodeWithValue,
  normalizeNetwork,
  txHasTacitEnvelopeStart,
  validateRpcBlock,
  validateRpcBlockHeader,
  validateStrictSourceBlock,
  type BitcoinBlock,
  type BitcoinNetwork,
  type Tx,
  type VinEntry,
  type VoutEntry,
} from '../../src/index.ts'
import type { WorkerEnv } from './index.ts'

type NetworkRpcEnvKey = `BITCOIN_RPC_URL_${Uppercase<BitcoinNetwork>}`
type NetworkStartEnvKey = `START_HEIGHT_${Uppercase<BitcoinNetwork>}`

function workerNetwork(env: WorkerEnv): BitcoinNetwork {
  return normalizeNetwork(env.BITCOIN_NETWORK)
}

export function getRpcUrls(env: WorkerEnv): string[] {
  const rpcKey = `BITCOIN_RPC_URL_${workerNetwork(env).toUpperCase()}` as NetworkRpcEnvKey
  const raw = env[rpcKey] || env.BITCOIN_RPC_URLS || env.BITCOIN_RPC_URL || ''
  return raw.split(',').map(s => s.trim()).filter(Boolean)
}

let rpcCursor = 0

export async function rpc<T>(env: WorkerEnv, method: string, params: unknown[] = []): Promise<T> {
  const urls = getRpcUrls(env)
  if (!urls.length) throw new Error('BITCOIN_RPC_URL_<NETWORK>, BITCOIN_RPC_URL, or BITCOIN_RPC_URLS is not configured')
  const start = rpcCursor++ % urls.length
  let lastErr: unknown
  for (let i = 0; i < urls.length; i++) {
    const rawUrl = urls[(start + i) % urls.length]
    try {
      const parsed = new URL(rawUrl)
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (env.BITCOIN_RPC_AUTH) {
        headers.authorization = env.BITCOIN_RPC_AUTH
      } else if (parsed.username || parsed.password) {
        headers.authorization = `Basic ${btoa(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`)}`
        parsed.username = ''
        parsed.password = ''
      }
      const res = await fetch(parsed.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`)
      const json = (await res.json()) as { result?: T; error?: { message: string } }
      if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`)
      return json.result as T
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

export function satsToBtc(sats: number): number {
  return Number((sats / 1e8).toFixed(8))
}

export interface BitcoinTxRpcSource {
  node: Tx
  rawBytes?: Uint8Array
  vin: { node: VinEntry; witness: Uint8Array[] }[]
  vout?: { node: VoutEntry }[]
}

/** Format a decoded Tx archive into exact Bitcoin Core RPC transaction JSON. */
export function formatBitcoinTxRpc(tx: BitcoinTxRpcSource): Record<string, unknown> {
  const node = tx.node
  const vout = tx.vout ?? node.vout.map(value => ({ node: value }))
  return {
    txid: bytesToHex(node.txid),
    hash: node.wtxid ? bytesToHex(node.wtxid) : bytesToHex(node.txid),
    version: node.version,
    ...(typeof node.size === 'number' ? { size: node.size } : {}),
    ...(typeof node.weight === 'number' ? { vsize: Math.ceil(node.weight / 4), weight: node.weight } : {}),
    locktime: node.locktime,
    ...(typeof node.fee === 'number' ? { fee: satsToBtc(node.fee) } : {}),
    ...(tx.rawBytes ? { hex: bytesToHex(tx.rawBytes) } : {}),
    vin: tx.vin.map(v => ({
      txid: bytesToHex(v.node.txid),
      vout: v.node.vout,
      scriptSig: { hex: bytesToHex(v.node.sig) },
      txinwitness: v.witness.map(bytesToHex),
      sequence: v.node.sequence,
      ...(v.node.prevout ? {
        prevout: {
          ...(v.node.prevout.generated !== undefined ? { generated: v.node.prevout.generated } : {}),
          ...(v.node.prevout.height !== undefined ? { height: v.node.prevout.height } : {}),
          value: satsToBtc(v.node.prevout.value),
          scriptPubKey: { hex: bytesToHex(v.node.prevout.script) },
        },
      } : {}),
    })),
    vout: vout.map((o, idx) => ({
      value: satsToBtc(o.node.value),
      n: idx,
      scriptPubKey: { hex: bytesToHex(o.node.pubkey) },
    })),
  }
}

const generator = new DagTacitGenerator()

/** Recompute the single-row meta_stats table exactly (used after reorg rollback & re-ingest deletes). */
export function refreshMetaStatsStmt(env: WorkerEnv): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO meta_stats (id, tacit_blocks, txs, vouts, unspent_vouts)
     SELECT 1,
       (SELECT COUNT(*) FROM blocks WHERE block_cid IS NOT NULL),
       (SELECT COUNT(*) FROM txs),
       (SELECT COUNT(*) FROM vouts),
       (SELECT COUNT(*) FROM vouts WHERE spent_by_txid IS NULL)`,
  )
}

/** Pack rows into JSON strings for json_each(?) binds, capped by row count AND serialized byte size. */
function chunkJsonRows<T>(rows: T[], maxRows = 2000, maxBytes = 512_000): string[] {
  const chunks: string[] = []
  let current: T[] = []
  let bytes = 2
  for (const row of rows) {
    const rowJson = JSON.stringify(row)
    if (current.length && (current.length >= maxRows || bytes + rowJson.length + 1 > maxBytes)) {
      chunks.push(JSON.stringify(current))
      current = []
      bytes = 2
    }
    current.push(row)
    bytes += rowJson.length + 1
  }
  if (current.length) chunks.push(JSON.stringify(current))
  return chunks
}

/** REORG_WINDOW bounds each D1 page. Confirm the surviving tip before mutating the index. */
export async function checkAndHandleReorg(env: WorkerEnv, windowSize: number): Promise<number | null> {
  if (!Number.isSafeInteger(windowSize) || windowSize < 1) throw new Error('Invalid REORG_WINDOW')
  let rollbackFrom: number | null = null
  search: while (true) {
    const page: D1Result<{ height: number; hash: string }> = await env.DB.prepare(
      'SELECT height, hash FROM blocks WHERE height < ? ORDER BY height DESC LIMIT ?',
    ).bind(rollbackFrom ?? Number.MAX_SAFE_INTEGER, windowSize).all()
    for (const row of page.results) {
      const chainHash = await rpc<string>(env, 'getblockhash', [row.height])
      if (typeof chainHash !== 'string' || !/^[0-9a-f]{64}$/i.test(chainHash)) throw new Error('Invalid RPC block hash')
      if (chainHash.toLowerCase() === row.hash.toLowerCase()) break search
      rollbackFrom = row.height
    }
    if (page.results.length < windowSize) break
  }

  if (rollbackFrom !== null) {
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE vouts SET spent_by_txid = NULL WHERE spent_by_txid IN (SELECT txid FROM txs WHERE height >= ?)',
      ).bind(rollbackFrom),
      env.DB.prepare('DELETE FROM blocks WHERE height >= ?').bind(rollbackFrom),
      refreshMetaStatsStmt(env),
    ])
    console.log(`[reorg] rolled back D1 from height ${rollbackFrom}`)
    return rollbackFrom
  }
  return null
}

/** Ingest a single BitcoinBlock into R2 (1 immutable Block CAR at cars/<blockCid>.car) + D1 (single batch). */
export async function ingestBlock(
  env: WorkerEnv,
  block: BitcoinBlock,
  allTxids?: string[],
): Promise<{
  height: number
  blockCid: string | null
  tacitTxs: number
  carBytes: number
  ingestMs: number
  dagMs: number
  r2Ms: number
  dbMs: number
}> {
  const t0 = Date.now()
  const [lastTacit, existing] = await Promise.all([
    env.DB.prepare(
      'SELECT tacit_index, block_cid FROM blocks WHERE block_cid IS NOT NULL AND height < ? ORDER BY height DESC LIMIT 1',
    ).bind(block.height).first<{ tacit_index: number; block_cid: string }>(),
    env.DB.prepare('SELECT block_cid FROM blocks WHERE height = ?').bind(block.height).first<{ block_cid: string | null }>(),
  ])

  const prevCid = lastTacit ? CID.parse(lastTacit.block_cid) : null
  const nextTacitIndex = lastTacit ? lastTacit.tacit_index + 1 : 0
  if (!Array.isArray(block.tx)) {
    throw new Error(`Missing or invalid Bitcoin RPC block tx array #${block.height}`)
  }
  if (allTxids) {
    // Stripped block: validate the header identity and require the full ordered txid list.
    validateRpcBlockHeader(block, block.height)
    if (typeof block.nTx !== 'number' || allTxids.length !== block.nTx) {
      throw new Error(`Missing or invalid allTxids for stripped block #${block.height} (got ${allTxids.length}, nTx=${block.nTx})`)
    }
  } else if (block.tx.length === 0 && block.nTx !== 0) {
    // Stripped non-Tacit marker from backfill-local: full tx payload is intentionally omitted.
    validateRpcBlockHeader(block, block.height)
  } else if (block.tx.length > 0 || block.nTx !== 0) {
    // Full block: enforce Bitcoin RPC block identity before indexing. The self-consistent
    // empty shape (nTx = 0, tx = []) is allowed so non-Tacit "sync marker" blocks still ingest.
    validateRpcBlock(block, block.height)
  }
  block.tx.forEach((t, i) => { if (typeof t.tx_index !== 'number') t.tx_index = i })
  validateStrictSourceBlock(block)
  const tDag0 = Date.now()
  const built = generator.fromBlock(block, prevCid, nextTacitIndex, allTxids ?? block.tx.map(t => t.txid))
  const dagMs = Date.now() - tDag0
  const now = Math.floor(Date.now() / 1000)

  if (!built) {
    const tDb0 = Date.now()
    if (existing?.block_cid) {
      // Re-ingest that replaces a Tacit block with a non-Tacit one: clear spend marks left
      // by its old txs, cascade-delete its rows, then recompute meta_stats exactly.
      await env.DB.batch([
        env.DB.prepare('UPDATE vouts SET spent_by_txid = NULL WHERE spent_by_txid IN (SELECT txid FROM txs WHERE height = ?)').bind(block.height),
        env.DB.prepare('DELETE FROM blocks WHERE height = ?').bind(block.height),
        refreshMetaStatsStmt(env),
      ])
    }
    await env.DB.prepare(
      `INSERT OR REPLACE INTO blocks (height, hash, prev_hash, time, tacit_index, block_cid, parent_cid, tx_count, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, 0, ?)`,
    ).bind(block.height, block.hash, block.previousblockhash ?? null, block.time, now).run()
    return {
      height: block.height,
      blockCid: null,
      tacitTxs: 0,
      carBytes: 0,
      ingestMs: Date.now() - t0,
      dagMs,
      r2Ms: 0,
      dbMs: Date.now() - tDb0,
    }
  }

  const processed = built.processed
  const blockCidStr = processed.blockCid.toString()
  // 1 single R2 put() per Tacit block (cars/<blockCid>.car); D1 stores exact (car_offset, car_len) for O(1) range reads
  const tR20 = Date.now()
  await env.CARS.put(`cars/${blockCidStr}.car`, built.carBytes, {
    httpMetadata: { contentType: 'application/vnd.ipld.car' },
    customMetadata: { height: String(block.height) },
  })
  const r2Ms = Date.now() - tR20

  const offsets = indexCarOffsets(built.carBytes)
  const blockSlice = offsets.get(blockCidStr)
  if (!blockSlice) throw new Error(`Missing block offset in CAR for ${blockCidStr}`)

  const stmts: D1PreparedStatement[] = []
  if (existing?.block_cid) {
    // Re-ingest of an existing Tacit block: clear spend marks left by its old txs before the
    // cascade delete, then recompute meta_stats exactly at the end of the batch.
    stmts.push(
      env.DB.prepare('UPDATE vouts SET spent_by_txid = NULL WHERE spent_by_txid IN (SELECT txid FROM txs WHERE height = ?)').bind(block.height),
      env.DB.prepare('DELETE FROM blocks WHERE height = ?').bind(block.height),
    )
  }
  stmts.push(
    env.DB.prepare(
      `INSERT OR REPLACE INTO blocks (height, hash, prev_hash, time, tacit_index, block_cid, parent_cid, tx_count, car_offset, car_len, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      block.height,
      block.hash,
      block.previousblockhash ?? null,
      block.time,
      nextTacitIndex,
      blockCidStr,
      prevCid ? prevCid.toString() : null,
      processed.tacitTxCount,
      blockSlice.offset,
      blockSlice.length,
      now,
    ),
  )

  const blobRows: [string, number, number][] = []
  const txRows: [string, number, string, number | null, number, number, number][] = []
  const voutRows: [string, number, string, number][] = []
  const spendRows: [string, string, number][] = []

  for (const [key, entry] of processed.cids) {
    if (key.startsWith('witness-')) {
      const wCid = entry.cid.toString()
      const wSlice = offsets.get(wCid)
      if (wSlice) {
        blobRows.push([wCid, wSlice.offset, wSlice.length])
      }
      continue
    }
    if (!key.startsWith('tx-')) continue
    const txNode = nodeWithValue(entry, 'tx node').node as Tx
    const txid = bytesToHex(txNode.txid)
    const txCid = entry.cid.toString()
    const txSlice = offsets.get(txCid)
    if (!txSlice) throw new Error(`Missing tx offset in CAR for ${txCid}`)

    txRows.push([txid, txNode.index, txCid, txNode.fee, txNode.merkleProof ? 1 : 0, txSlice.offset, txSlice.length])

    for (let n = 0; n < txNode.vout.length; n++) {
      const voutNode = txNode.vout[n] as VoutEntry
      voutRows.push([txid, n, bytesToHex(voutNode.pubkey), voutNode.value])
    }
    for (let i = 0; i < txNode.vin.length; i++) {
      const vinNode = txNode.vin[i] as VinEntry
      spendRows.push([txid, bytesToHex(vinNode.txid), vinNode.vout])
    }
  }

  // Deduplicate spend targets by prevout: an in-block spend hits a vout this same batch inserts,
  // a prior spend decrements unspent_vouts only if the target is still unspent today.
  const voutKeys = new Set(voutRows.map(([vTxid, n]) => `${vTxid}:${n}`))
  const seenSpends = new Set<string>()
  const priorSpends: [string, string, number][] = []
  let intraBlockSpends = 0
  for (const [spendTxid, prevTxid, prevVout] of spendRows) {
    const key = `${prevTxid}:${prevVout}`
    if (seenSpends.has(key)) continue
    seenSpends.add(key)
    if (voutKeys.has(key)) intraBlockSpends++
    else priorSpends.push([spendTxid, prevTxid, prevVout])
  }

  let priorNewlySpent = 0
  for (const chunk of chunkJsonRows(priorSpends)) {
    const counted = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM json_each(?) AS s
       JOIN vouts v ON v.txid = json_extract(s.value, '$[1]') AND v.n = json_extract(s.value, '$[2]')
       WHERE v.spent_by_txid IS NULL`,
    ).bind(chunk).first<{ c: number }>()
    priorNewlySpent += counted?.c ?? 0
  }

  // Pack rows into byte-capped json_each(?) statements inside 1 atomic DB.batch()
  for (const chunk of chunkJsonRows(blobRows)) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO raw_blobs (cid, height, block_cid, car_offset, car_len)
         SELECT json_extract(value, '$[0]'), ?, ?, json_extract(value, '$[1]'), json_extract(value, '$[2]')
         FROM json_each(?)`,
      ).bind(block.height, blockCidStr, chunk),
    )
  }
  for (const chunk of chunkJsonRows(txRows)) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO txs (txid, height, tx_index, tx_cid, block_cid, fee, has_merkle_proof, car_offset, car_len)
         SELECT json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), json_extract(value, '$[2]'), ?,
                json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]')
         FROM json_each(?)`,
      ).bind(block.height, blockCidStr, chunk),
    )
  }
  for (const chunk of chunkJsonRows(voutRows)) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO vouts (txid, n, height, pubkey, value)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?, json_extract(value, '$[2]'), json_extract(value, '$[3]')
         FROM json_each(?)`,
      ).bind(block.height, chunk),
    )
  }
  for (const chunk of chunkJsonRows(spendRows)) {
    stmts.push(
      env.DB.prepare(
        `UPDATE vouts SET spent_by_txid = json_extract(s.value, '$[0]')
         FROM json_each(?) AS s
         WHERE vouts.txid = json_extract(s.value, '$[1]') AND vouts.n = json_extract(s.value, '$[2]')`,
      ).bind(chunk),
    )
  }
  if (existing?.block_cid) {
    stmts.push(refreshMetaStatsStmt(env))
  } else {
    stmts.push(
      env.DB.prepare(
        `UPDATE meta_stats SET tacit_blocks = tacit_blocks + 1, txs = txs + ?, vouts = vouts + ?,
         unspent_vouts = unspent_vouts + ? WHERE id = 1`,
      ).bind(txRows.length, voutRows.length, voutRows.length - intraBlockSpends - priorNewlySpent),
    )
  }

  const tDb0 = Date.now()
  await env.DB.batch(stmts)
  const dbMs = Date.now() - tDb0
  return {
    height: block.height,
    blockCid: blockCidStr,
    tacitTxs: processed.tacitTxCount,
    carBytes: built.carBytes.length,
    ingestMs: Date.now() - t0,
    dagMs,
    r2Ms,
    dbMs,
  }
}

export async function indexNextBlock(env: WorkerEnv): Promise<{ indexed: number | null; tacitTxs: number }> {
  const network = workerNetwork(env)
  const startKey = `START_HEIGHT_${network.toUpperCase()}` as NetworkStartEnvKey
  const rawStartHeight = env[startKey] || env.START_HEIGHT
  const startHeight = rawStartHeight ? Number(rawStartHeight) : NETWORK_INIT_HEIGHTS[network]
  if (!Number.isSafeInteger(startHeight) || startHeight < 0) throw new Error(`Invalid START_HEIGHT for ${network}: ${startHeight}`)
  const tipHeight = await rpc<number>(env, 'getblockcount')
  const latest = await env.DB.prepare('SELECT height FROM blocks ORDER BY height DESC LIMIT 1').first<{ height: number }>()
  const nextHeight = latest ? latest.height + 1 : startHeight
  if (nextHeight > tipHeight) return { indexed: null, tacitTxs: 0 }

  const blockHash = await rpc<string>(env, 'getblockhash', [nextHeight])
  // Verbosity 2 (~3x smaller JSON) to check for OP_FALSE OP_IF <push "TACIT"> start; upgrade to
  // verbosity 3 ONLY when a Tacit tx is present so VinEntry.prevout (value, script, height,
  // generated) produces 100% identical CIDv1 roots to full-node CLI archives.
  let block = await rpc<BitcoinBlock>(env, 'getblock', [blockHash, 2])
  if (block.tx.some(txHasTacitEnvelopeStart)) {
    block = await rpc<BitcoinBlock>(env, 'getblock', [blockHash, 3])
  }

  const res = await ingestBlock(env, block)
  return { indexed: res.height, tacitTxs: res.tacitTxs }
}
