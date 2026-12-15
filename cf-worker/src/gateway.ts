import { CID } from 'multiformats/cid'
import * as dagCbor from '@ipld/dag-cbor'
import { RAW_CODEC, bytesToHex, cidDigestMatches, serializeBitcoinTx, type Tx } from '../../src/index.ts'
import type { WorkerEnv } from './index.ts'
import { formatBitcoinTxRpc } from './ingest.ts'

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const NEGATIVE_CACHE = 'public, max-age=10'
const CID_RE = /^b[a-z2-7]{7,220}$/
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-admin-token',
} as const

function jsonResponse(data: unknown, status = 200, cacheControl = NEGATIVE_CACHE): Response {
  return Response.json(data, {
    status,
    headers: { ...CORS_HEADERS, 'cache-control': cacheControl },
  })
}

/** O(1) R2 byte-range read of a single DAG-CBOR or raw block payload inside cars/<blockCid>.car. */
export async function readCarRange(env: WorkerEnv, blockCid: string, offset: number, length: number): Promise<Uint8Array | null> {
  const obj = await env.CARS.get(`cars/${blockCid}.car`, { range: { offset, length } })
  if (!obj) return null
  return new Uint8Array(await obj.arrayBuffer())
}

/** Look up a CID's (block_cid, car_offset, car_len) in D1 and fetch its exact bytes via 1 R2 range read. */
export async function loadCidNode(env: WorkerEnv, targetCid: CID): Promise<{ bytes: Uint8Array; value: unknown; isRaw: boolean; blockCid: string } | null> {
  const cidStr = targetCid.toString()
  const loc = await env.DB.prepare(
    `SELECT block_cid, car_offset, car_len FROM blocks WHERE block_cid = ? AND car_offset IS NOT NULL
     UNION ALL SELECT block_cid, car_offset, car_len FROM txs WHERE tx_cid = ?
     UNION ALL SELECT block_cid, car_offset, car_len FROM raw_blobs WHERE cid = ?
     LIMIT 1`,
  ).bind(cidStr, cidStr, cidStr).first<{ block_cid: string; car_offset: number; car_len: number }>()
  if (!loc) return null
  if (targetCid.code !== RAW_CODEC && targetCid.code !== dagCbor.code) return null
  const bytes = await readCarRange(env, loc.block_cid, loc.car_offset, loc.car_len)
  if (!bytes) return null
  // Fail closed: stored bytes must hash to the requested CID's sha2-256 multihash.
  if (!cidDigestMatches(targetCid, bytes)) return null
  if (targetCid.code === RAW_CODEC) {
    return { bytes, value: bytes, isRaw: true, blockCid: loc.block_cid }
  }
  return { bytes, value: dagCbor.decode(bytes), isRaw: false, blockCid: loc.block_cid }
}

/** Decode a DAG-CBOR range slice only after verifying it matches the expected CID. */
export function decodeDagCborNode(bytes: Uint8Array, expectedCid: string | CID): unknown {
  const cid = typeof expectedCid === 'string' ? CID.parse(expectedCid) : expectedCid
  if (cid.code !== dagCbor.code || !cidDigestMatches(cid, bytes)) {
    throw new Error(`CID verification failed for ${cid.toString()}`)
  }
  return dagCbor.decode(bytes)
}

/** Resolve any >64KB raw witness CID links inside a Tx node and return exact Bitcoin Core RPC tx JSON. */
export async function resolveAndFormatTx(env: WorkerEnv, txNode: Tx): Promise<Record<string, unknown>> {
  const vin = await Promise.all(
    txNode.vin.map(async node => {
      const witness = await Promise.all(
        node.witness.map(async item => {
          if (item instanceof Uint8Array) return item
          const wCid = CID.asCID(item)
          if (!wCid) throw new Error('Invalid witness item link in Tx node')
          const loaded = await loadCidNode(env, wCid)
          if (!loaded) throw new Error(`Missing raw witness block in R2/D1: ${wCid.toString()}`)
          return loaded.bytes
        }),
      )
      return { node, witness }
    }),
  )
  const rawBytes = serializeBitcoinTx({
    version: txNode.version,
    locktime: txNode.locktime,
    vin: vin.map(v => ({ txid: v.node.txid, vout: v.node.vout, sig: v.node.sig, sequence: v.node.sequence, witness: v.witness })),
    vout: txNode.vout.map(o => ({ value: o.value, pubkey: o.pubkey })),
  })
  return formatBitcoinTxRpc({ node: txNode, rawBytes, vin, vout: txNode.vout.map(node => ({ node })) })
}

class ResolveBudgetError extends Error {}

/** Recursively resolve child CID links via CAR byte-range reads (used for ?resolve=true on /ipfs/:cidv1). */
async function resolveFromR2(
  env: WorkerEnv,
  value: unknown,
  depth = 4,
  skipKeys?: ReadonlySet<string>,
  budget: { remaining: number } = { remaining: 100 },
): Promise<unknown> {
  if (value instanceof Uint8Array) return bytesToHex(value)
  const cidVal = CID.asCID(value)
  if (cidVal !== null) {
    if (budget.remaining <= 0) throw new ResolveBudgetError('CID resolution fan-out limit exceeded')
    budget.remaining--
    const cidStr = cidVal.toString()
    if (depth <= 0) return cidStr
    const loaded = await loadCidNode(env, cidVal)
    if (!loaded) return cidStr
    if (loaded.isRaw) return bytesToHex(loaded.bytes)
    return resolveFromR2(env, loaded.value, depth - 1, skipKeys, budget)
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map(item => resolveFromR2(env, item, depth, skipKeys, budget)))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === 'parent' || skipKeys?.has(k) ? toJsonSafe(v) : await resolveFromR2(env, v, depth, skipKeys, budget)
    }
    return out
  }
  return value
}

/** Cap IPLD path depth to bound D1 + R2 lookups per gateway request. */
const MAX_IPFS_PATH_SEGMENTS = 16

/** Traverse IPLD path segments via O(1) CAR byte-range reads. */
export async function traverseR2Path(
  env: WorkerEnv,
  rootCidStr: string,
  segments: string[],
): Promise<{ cid: string | null; bytes: Uint8Array | null; isRaw: boolean; value: unknown } | null> {
  if (segments.length > MAX_IPFS_PATH_SEGMENTS) return null
  let parsedRoot: CID
  try { parsedRoot = CID.parse(rootCidStr) } catch { return null }
  const rootLoaded = await loadCidNode(env, parsedRoot)
  if (!rootLoaded) return null
  let curCid: string | null = rootCidStr
  let curBytes: Uint8Array | null = rootLoaded.bytes
  let curIsRaw = rootLoaded.isRaw
  let cur: unknown = rootLoaded.value

  for (const seg of segments) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return null
      const idx = Number(seg)
      if (idx < 0 || idx >= cur.length) return null
      cur = cur[idx]
    } else if (cur && typeof cur === 'object' && !(cur instanceof Uint8Array) && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg]
    } else {
      return null
    }
    const nextCid = CID.asCID(cur)
    if (nextCid !== null) {
      curCid = nextCid.toString()
      const nextLoaded = await loadCidNode(env, nextCid)
      if (!nextLoaded) return null
      curBytes = nextLoaded.bytes
      curIsRaw = nextLoaded.isRaw
      cur = nextLoaded.value
    } else {
      curCid = null
      curBytes = null
      curIsRaw = false
    }
  }
  return { cid: curCid, bytes: curBytes, isRaw: curIsRaw, value: cur }
}

/** Find the owning Block CAR CID in D1 for any block/tx/raw_blob CID (used for ?format=car). */
export async function findOwningBlockCid(env: WorkerEnv, cid: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT block_cid FROM blocks WHERE block_cid = ?
     UNION ALL SELECT block_cid FROM txs WHERE tx_cid = ?
     UNION ALL SELECT block_cid FROM raw_blobs WHERE cid = ?
     LIMIT 1`,
  ).bind(cid, cid, cid).first<{ block_cid: string }>()
  return row?.block_cid ?? null
}

export function toJsonSafe(value: unknown): unknown {
  if (value instanceof Uint8Array) return bytesToHex(value)
  if (CID.asCID(value) !== null) return String(value)
  if (Array.isArray(value)) return value.map(toJsonSafe)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = toJsonSafe(v)
    return out
  }
  return value
}

export async function handleIpfsRequest(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
  const path = url.pathname
  const rawTail = path.startsWith('/ipfs/') ? path.slice('/ipfs/'.length) : path.slice('/v1/cid/'.length)
  const [nodeCid, ...segments] = rawTail.split('/').filter(Boolean)
  if (!nodeCid || !CID_RE.test(nodeCid)) return jsonResponse({ error: 'Invalid CIDv1' }, 400, NEGATIVE_CACHE)
  const format = url.searchParams.get('format')
  const accept = request.headers.get('accept') ?? ''
  const wantsCar = segments.length === 0 && (format === 'car' || (!format && accept.includes('application/vnd.ipld.car')))
  const wantsCbor = format === 'dag-cbor' || format === 'raw' || url.searchParams.get('raw') === 'true' || (!format && accept.includes('application/vnd.ipld.dag-cbor'))
  const gwBase = { ...CORS_HEADERS, 'cache-control': IMMUTABLE_CACHE, 'x-content-type-options': 'nosniff', vary: 'Accept' }
  if (wantsCar) {
    const blockCid = url.searchParams.get('blockCid') ?? (await findOwningBlockCid(env, nodeCid)) ?? nodeCid
    if (request.method === 'HEAD') {
      const head = await env.CARS.head(`cars/${blockCid}.car`)
      if (!head) return new Response(null, { status: 404, headers: CORS_HEADERS })
      return new Response(null, {
        status: 200,
        headers: { ...gwBase, 'content-type': 'application/vnd.ipld.car; version=1', 'content-length': String(head.size), etag: `"${blockCid}.car"` },
      })
    }
    const carObj = await env.CARS.get(`cars/${blockCid}.car`)
    if (!carObj) return jsonResponse({ error: 'CAR not found' }, 404, NEGATIVE_CACHE)
    return new Response(carObj.body, {
      headers: {
        ...gwBase,
        'content-type': 'application/vnd.ipld.car; version=1',
        'content-disposition': `attachment; filename="${blockCid}.car"`,
        etag: `"${blockCid}.car"`,
      },
    })
  }

  if (request.method === 'HEAD' && segments.length === 0) {
    const owning = await findOwningBlockCid(env, nodeCid)
    if (!owning) return new Response(null, { status: 404, headers: CORS_HEADERS })
    return new Response(null, {
      status: 200,
      headers: { ...gwBase, 'content-type': wantsCbor ? 'application/vnd.ipld.dag-cbor' : 'application/json', etag: `"${nodeCid}"` },
    })
  }
  const resolved = await traverseR2Path(env, nodeCid, segments)
  if (!resolved) return jsonResponse({ error: 'IPLD path not found' }, 404, NEGATIVE_CACHE)
  if (wantsCbor) {
    if (!resolved.bytes) return jsonResponse({ error: 'Target is not a standalone IPLD block' }, 400, NEGATIVE_CACHE)
    const contentType = resolved.isRaw ? 'application/octet-stream' : 'application/vnd.ipld.dag-cbor'
    return new Response(resolved.bytes, {
      headers: { ...gwBase, 'content-type': contentType, etag: `"${resolved.cid ?? nodeCid}.${resolved.isRaw ? 'raw' : 'dag-cbor'}"` },
    })
  }
  let data: unknown
  try {
    data = url.searchParams.get('resolve') === 'true'
      ? await resolveFromR2(env, resolved.value, 8)
      : toJsonSafe(resolved.value)
  } catch (err) {
    if (err instanceof ResolveBudgetError) {
      return jsonResponse({
        error: 'CID resolution fan-out limit exceeded (max 100 linked nodes); use ?format=car or /v1/block/:id/txs',
      }, 413, NEGATIVE_CACHE)
    }
    throw err
  }
  return Response.json(data, {
    headers: { ...gwBase, etag: `"${resolved.cid ?? nodeCid}.json"` },
  })
}
