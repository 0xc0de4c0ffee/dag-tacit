import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  buildMerkleBranch,
  bytesToHex,
  computeMerkleRootFromBranch,
  hashDisplayHex,
  hexToBytes,
  serializeBitcoinTx,
  serializeBlockHeader,
  txHasTacitEnvelopeStart,
  type BitcoinBlock,
  type BitcoinTx,
} from '../../src/index.ts'

const PORT = 8791
const BASE = `http://127.0.0.1:${PORT}`
const TEST_STATE_DIR = join(tmpdir(), `dag-tacit-cf-test-${process.pid}`)
const AUTH = 'Bearer test-secret'
const ADMIN_HEADERS = { 'content-type': 'application/json', authorization: AUTH }
const STRICT_BLOCK = JSON.parse(
  readFileSync(resolve(import.meta.dir, '../../tests/fixtures/strict-block-948876.json'), 'utf8'),
) as BitcoinBlock
const STRICT_HEIGHT = STRICT_BLOCK.height
const STRICT_TX = STRICT_BLOCK.tx.find(tx => txHasTacitEnvelopeStart(tx))!
if (!STRICT_TX) throw new Error('strict fixture has no Tacit transaction')
const TEMPLATE_PREVOUT = STRICT_TX.vin[0].prevout!

function makeRawTx(
  prevTxid: string,
  prevVout: number,
  prevScriptHex: string,
  prevValueSats: number,
  outputValueSats: number,
  txIndex = 0,
): BitcoinTx {
  const witness = STRICT_TX.vin[0].txinwitness!.map(hexToBytes)
  const prevScript = hexToBytes(prevScriptHex)
  const outputScript = hexToBytes(`5120${'cd'.repeat(32)}`)
  const normalized = {
    version: 2,
    locktime: 0,
    vin: [{ txid: hexToBytes(prevTxid), vout: prevVout, sig: new Uint8Array(), sequence: 0xfffffffd, witness }],
    vout: [{ value: outputValueSats, pubkey: outputScript }],
  }
  const raw = serializeBitcoinTx(normalized)
  const stripped = serializeBitcoinTx({ ...normalized, vin: normalized.vin.map(vin => ({ ...vin, witness: [] })) })
  return {
    txid: hashDisplayHex(stripped),
    tx_index: txIndex,
    hash: hashDisplayHex(raw),
    version: 2,
    locktime: 0,
    size: raw.length,
    weight: stripped.length * 3 + raw.length,
    fee: (prevValueSats - outputValueSats) / 1e8,
    hex: bytesToHex(raw),
    vin: [{
      txid: prevTxid,
      vout: prevVout,
      sequence: 0xfffffffd,
      scriptSig: { hex: '' },
      txinwitness: STRICT_TX.vin[0].txinwitness!,
      prevout: {
        value: prevValueSats / 1e8,
        scriptPubKey: { hex: bytesToHex(prevScript) },
        height: 948000,
        generated: false,
      },
    }],
    vout: [{ n: 0, value: outputValueSats / 1e8, scriptPubKey: { hex: bytesToHex(outputScript) } }],
  }
}

function makeStrictBlock(
  height: number,
  txs: BitcoinTx[],
  previousblockhash: string,
  options: { time?: number; nonce?: number } = {},
): BitcoinBlock {
  const txids = txs.map(tx => tx.txid)
  const merkleroot = txids.length
    ? computeMerkleRootFromBranch(txids[0]!, 0, buildMerkleBranch(txids, 0).branch)
    : '00'.repeat(32)
  const fields = {
    version: 0x20000000,
    previousblockhash,
    merkleroot,
    time: options.time ?? 1733200000 + height,
    bits: '207fffff',
    nonce: options.nonce ?? height,
  }
  return {
    height,
    hash: hashDisplayHex(serializeBlockHeader(fields)),
    previousblockhash,
    merkleroot,
    version: fields.version,
    bits: fields.bits,
    nonce: fields.nonce,
    time: fields.time,
    nTx: txs.length,
    tx: txs,
  }
}

let proc: ReturnType<typeof Bun.spawn> | null = null

const WORKER_CWD = resolve(import.meta.dir, '..')
// Prefer the project-local wrangler (matches the compatibility_date's workerd); fall back to PATH
const WRANGLER_BIN = Bun.which(resolve(WORKER_CWD, 'node_modules/.bin/wrangler'))
  ?? Bun.which('wrangler')
  ?? `${homedir()}/.yarn/bin/wrangler`
const D1_ENV = {
  ...process.env,
  CI: 'true',
  PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${homedir()}/.yarn/bin:${process.env.PATH ?? ''}`,
}

function d1Exec(sql: string): void {
  const res = Bun.spawnSync(
    [WRANGLER_BIN, 'd1', 'execute', 'dag-tacit-db', '--local', '--persist-to', TEST_STATE_DIR, '--command', sql],
    { cwd: WORKER_CWD, env: D1_ENV },
  )
  if (res.exitCode !== 0) throw new Error(`d1 execute failed: ${res.stderr.toString()}`)
}

async function waitForReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // retry
    }
    await Bun.sleep(250)
  }
  throw new Error(`wrangler dev did not become ready at ${url}`)
}

beforeAll(async () => {
  // Apply migration to isolated temp state so tests NEVER pollute local mainnet .wrangler/state
  Bun.spawnSync([WRANGLER_BIN, 'd1', 'migrations', 'apply', 'dag-tacit-db', '--local', '--persist-to', TEST_STATE_DIR], {
    cwd: WORKER_CWD,
    env: D1_ENV,
  })
  proc = Bun.spawn([WRANGLER_BIN, 'dev', '--local', '--persist-to', TEST_STATE_DIR, '--port', String(PORT), '--test-scheduled', '--var', 'ALLOW_LOCAL_ADMIN:true', '--var', 'ADMIN_TOKEN:test-secret'], {
    cwd: WORKER_CWD,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${homedir()}/.yarn/bin:${process.env.PATH ?? ''}`, NO_PROXY: '127.0.0.1,localhost', http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '' },
  })
  await waitForReady(`${BASE}/health`, 25_000)
}, 45_000)

afterAll(() => {
  proc?.kill()
  rmSync(TEST_STATE_DIR, { recursive: true, force: true })
})

describe('cf-worker local integration (D1 + R2 + DO + /v1 API)', () => {
  let blockCid = ''
  let txid = ''
  let txCid = ''
  let pubkey = ''

  test('POST /admin/ingest archives real strict mainnet block 948876 into R2 + D1', async () => {
    const res = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify(STRICT_BLOCK),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; height: number; blockCid: string; tacitTxs: number }
    expect(body.ok).toBe(true)
    expect(body.height).toBe(STRICT_HEIGHT)
    expect(body.blockCid.startsWith('bafy')).toBe(true)
    expect(body.tacitTxs).toBe(1)
    blockCid = body.blockCid
  })

  test('GET / serves Explorer Home UI and GET /health returns syncedHeight & stats', async () => {
    const uiRes = await fetch(`${BASE}/`)
    expect(uiRes.status).toBe(200)
    expect(uiRes.headers.get('content-type')).toContain('text/html')
    expect(await uiRes.text()).toContain('Latest Tacit Blocks')

    const res = await fetch(`${BASE}/health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; syncedHeight: number; stats: { blocks: number; txs: number; vouts: number } }
    expect(body.ok).toBe(true)
    expect(body.syncedHeight).toBeGreaterThanOrEqual(STRICT_HEIGHT)
    expect(body.stats.txs).toBeGreaterThanOrEqual(1)
    expect(body.stats.vouts).toBeGreaterThanOrEqual(1)
  })

  test('GET /v1/blocks (Tacit-only with total/hasMore/nextCursor), /v1/blocks/:id, and /v1/blocks/:id/txs', async () => {
    const listRes = await fetch(`${BASE}/v1/blocks?limit=5&offset=0`)
    expect(listRes.status).toBe(200)
    expect(listRes.headers.get('cache-control')).toContain('max-age=30')
    const listBody = (await listRes.json()) as { total: number; hasMore: boolean; nextCursor: number | null; blocks: Record<string, unknown>[] }
    expect(listBody.total).toBeGreaterThanOrEqual(1)
    expect(listBody.blocks.every(b => !('block_cid' in b) && typeof b.hash === 'string')).toBe(true)

    const byHeight = await fetch(`${BASE}/v1/block/${STRICT_HEIGHT}`)
    expect(byHeight.status).toBe(200)
    const blk = (await byHeight.json()) as Record<string, unknown> & {
      cid: string; block: number; height: number; hash: string; version: number; merkleroot: string;
      time: number; nonce: number; bits: string; previousblockhash: string; nTx: number;
      tx: (Record<string, unknown> & { txid: string; hash: string; size?: number; vsize?: number; weight?: number; hex?: string; vin: { txinwitness: string[] }[]; vout: { value: number; scriptPubKey: { hex: string } }[] })[]
    }
    expect(blk.cid).toBe(blockCid)
    expect(blk.block).toBe(0)
    expect(blk.height).toBe(STRICT_HEIGHT)
    expect(blk.merkleroot.length).toBe(64)
    expect(blk.previousblockhash.length).toBe(64)
    expect(blk.bits.length).toBe(8)
    expect(typeof blk.version).toBe('number')
    expect(typeof blk.nonce).toBe('number')
    expect(blk.nTx).toBe(STRICT_BLOCK.nTx)
    expect(blk.tx.length).toBe(1)
    expect(blk.tx[0].vin[0].txinwitness.length).toBeGreaterThanOrEqual(2)
    // Pure Bitcoin Core RPC contract: zero invented fields
    for (const forbidden of ['carriers', 'frame', 'opcode', 'canonical', 'tacitBlockIndex', 'blockcid', 'parentCid']) {
      expect(forbidden in blk).toBe(false)
      expect(forbidden in blk.tx[0]).toBe(false)
    }
    if (typeof blk.tx[0].weight === 'number') {
      expect(blk.tx[0].vsize).toBe(Math.ceil(blk.tx[0].weight / 4))
    }
    txid = blk.tx[0].txid

    // Lookup by block hash & by block CID
    expect((await fetch(`${BASE}/v1/block/${blk.hash}`)).status).toBe(200)
    expect((await fetch(`${BASE}/v1/block/${blockCid}`)).status).toBe(200)

    const blkTxs = await fetch(`${BASE}/v1/block/${STRICT_HEIGHT}/txs/0?limit=10`)
    expect(blkTxs.status).toBe(200)
    const blkTxsBody = (await blkTxs.json()) as { total: number; tx: (Record<string, unknown> & { txid: string })[] }
    expect(blkTxsBody.total).toBe(1)
    expect(blkTxsBody.tx.length).toBe(1)
    expect('tx_cid' in blkTxsBody.tx[0]).toBe(false)
    // Get txCid from /ipfs/:blockCid (Block.txs is a direct Link[] array of Tx CIDs)
    const shallowBlk = (await (await fetch(`${BASE}/ipfs/${blockCid}`)).json()) as { txs: string[] }
    txCid = shallowBlk.txs[0]
  })

  test('GET /v1/tx/:id, /outspends, /merkle-proof, /v1/utxo/:txid/:vout, /v1/address/:pubkey', async () => {
    const txRes = await fetch(`${BASE}/v1/tx/${txid}`)
    expect(txRes.status).toBe(200)
    const txBody = (await txRes.json()) as Record<string, unknown> & { cid: string; blockhash: string; txid: string; hash: string; hex?: string; vin: { txinwitness: string[] }[]; vout: { value: number; scriptPubKey: { hex: string } }[] }
    expect(txBody.cid).toBe(txCid)
    expect(txBody.txid).toBe(txid)
    expect(txBody.blockhash.length).toBe(64)
    expect(txBody.vin.length).toBeGreaterThanOrEqual(1)
    expect(txBody.vin[0].txinwitness.length).toBeGreaterThanOrEqual(2)
    expect(txBody.vout.length).toBeGreaterThanOrEqual(1)
    for (const forbidden of ['carriers', 'frame', 'opcode', 'canonical']) {
      expect(forbidden in txBody).toBe(false)
    }
    pubkey = txBody.vout[0].scriptPubKey.hex

    if (txBody.hex) {
      const hexRes = await fetch(`${BASE}/v1/tx/${txid}/hex`)
      expect(hexRes.status).toBe(200)
      expect(await hexRes.text()).toBe(txBody.hex)
    }

    const txByCid = await fetch(`${BASE}/v1/tx/${txCid}`)
    expect(txByCid.status).toBe(200)

    const outspendsRes = await fetch(`${BASE}/v1/tx/${txid}/outspends`)
    expect(outspendsRes.status).toBe(200)
    const outspends = (await outspendsRes.json()) as { spent: boolean }[]
    expect(outspends.length).toBeGreaterThanOrEqual(1)

    const utxoRes = await fetch(`${BASE}/v1/utxo/${txid}/0`)
    expect(utxoRes.status).toBe(200)
    const utxoBody = (await utxoRes.json()) as { value: number }
    expect(utxoBody.value).toBe(0.00000546)

    const addrRes = await fetch(`${BASE}/v1/address/${pubkey}?unspentOnly=true`)
    expect(addrRes.status).toBe(200)
    const addrBody = (await addrRes.json()) as unknown[]
    expect(addrBody.length).toBeGreaterThanOrEqual(1)

    // Explorer endpoints: /v1/latest, /v1/txs, /v1/tx/:id/merkle-proof, /v1/search/:q
    const latest = (await (await fetch(`${BASE}/v1/latest`)).json()) as { syncedHeight: number; stats: { unspent_vouts: number } }
    expect(latest.syncedHeight).toBeGreaterThanOrEqual(STRICT_HEIGHT)
    expect(latest.stats.unspent_vouts).toBeGreaterThanOrEqual(1)

    const txFeed = (await (await fetch(`${BASE}/v1/txs?limit=5&offset=0`)).json()) as { total: number; txs: unknown[] }
    expect(txFeed.total).toBeGreaterThanOrEqual(1)

    const proofRes = await fetch(`${BASE}/v1/tx/${txid}/merkle-proof`)
    expect(proofRes.status).toBe(200)
    const proofBody = (await proofRes.json()) as { block_height: number; merkle: string[]; pos: number; header: { merkle: string; previous: string } }
    expect(proofBody.block_height).toBe(STRICT_HEIGHT)
    expect(Array.isArray(proofBody.merkle)).toBe(true)
    expect(typeof proofBody.header.merkle).toBe('string')
    expect(proofBody.header.merkle.length).toBe(64)
    expect(typeof proofBody.header.previous).toBe('string')
    expect(proofBody.header.previous.length).toBe(64)

    const sHeight = (await (await fetch(`${BASE}/v1/search/${STRICT_HEIGHT}`)).json()) as { kind: string }
    expect(sHeight.kind).toBe('block')
    const sTx = (await (await fetch(`${BASE}/v1/search/${txid}`)).json()) as { kind: string }
    expect(sTx.kind).toBe('tx')
    const sCid = (await (await fetch(`${BASE}/v1/search/${txCid}`)).json()) as { kind: string; blockCid: string }
    expect(sCid.kind).toBe('cid')
    const sAddr = (await (await fetch(`${BASE}/v1/search/${pubkey}`)).json()) as { kind: string }
    expect(sAddr.kind).toBe('address')
  })

  test('GET /ipfs/:cidv1 serves JSON, CARv1 (?format=car & Accept header), ?shallow=true, and raw DAG-CBOR', async () => {
    const blkJsonRes = await fetch(`${BASE}/ipfs/${blockCid}`)
    expect(blkJsonRes.status).toBe(200)
    expect(blkJsonRes.headers.get('content-type')).toContain('application/json')
    expect(blkJsonRes.headers.get('cache-control')).toContain('immutable')
    const blkNode = (await blkJsonRes.json()) as {
      v: number; block: number; height: number; parent: string | null; tx: number; txs: string[];
      header: { version: number; previous: string; merkle: string; bits: string; nonce: number; nTx: number }
    }
    expect(blkNode.v).toBe(1)
    expect(blkNode.block).toBe(0)
    expect(blkNode.height).toBe(STRICT_HEIGHT)
    expect(blkNode.parent).toBeNull()
    expect(Array.isArray(blkNode.txs)).toBe(true)
    expect(blkNode.txs[0].startsWith('bafy')).toBe(true)
    expect(blkNode.header.previous.length).toBe(64)
    expect(blkNode.header.merkle.length).toBe(64)
    expect(blkNode.header.bits.length).toBe(8)
    expect(typeof blkNode.header.version).toBe('number')
    expect(typeof blkNode.header.nonce).toBe('number')
    expect(blkNode.header.nTx).toBe(STRICT_BLOCK.nTx)

    const blkResolved = (await (await fetch(`${BASE}/ipfs/${blockCid}?resolve=true`)).json()) as { txs: Record<string, unknown>[] }
    expect(Array.isArray(blkResolved.txs)).toBe(true)
    expect('carriers' in blkResolved.txs[0]).toBe(false)

    const carRes = await fetch(`${BASE}/ipfs/${blockCid}?format=car`)
    expect(carRes.status).toBe(200)
    expect(carRes.headers.get('content-type')).toContain('application/vnd.ipld.car')
    expect(carRes.headers.get('content-disposition')).toContain(`${blockCid}.car`)
    expect(carRes.headers.get('vary')).toBe('Accept')
    expect(carRes.headers.get('cache-control')).toContain('immutable')
    expect((await carRes.arrayBuffer()).byteLength).toBeGreaterThan(1000)

    const carAccept = await fetch(`${BASE}/ipfs/${blockCid}`, { headers: { accept: 'application/vnd.ipld.car' } })
    expect(carAccept.status).toBe(200)
    expect(carAccept.headers.get('content-type')).toContain('application/vnd.ipld.car')

    const cborAccept = await fetch(`${BASE}/ipfs/${blockCid}`, { headers: { accept: 'application/vnd.ipld.dag-cbor' } })
    expect(cborAccept.status).toBe(200)
    expect(cborAccept.headers.get('content-type')).toBe('application/vnd.ipld.dag-cbor')

    const txJsonRes = await fetch(`${BASE}/ipfs/${txCid}`)
    expect(txJsonRes.status).toBe(200)
    const decoded = (await txJsonRes.json()) as Record<string, unknown> & { index: number; vin: unknown[]; vout: unknown[]; merkleProof?: string[] }
    expect(typeof decoded.index).toBe('number')
    expect(Array.isArray(decoded.vin)).toBe(true)
    expect(Array.isArray(decoded.vout)).toBe(true)
    if (decoded.merkleProof !== undefined) {
      expect(Array.isArray(decoded.merkleProof)).toBe(true)
    }
    for (const forbidden of ['carriers', 'frame', 'opcode', 'canonical']) {
      expect(forbidden in decoded).toBe(false)
    }

    const rawNode = await fetch(`${BASE}/ipfs/${txCid}?format=raw`)
    expect(rawNode.status).toBe(200)
    expect(rawNode.headers.get('content-type')).toBe('application/vnd.ipld.dag-cbor')

    const shallowNode = await fetch(`${BASE}/ipfs/${blockCid}`)
    expect(shallowNode.status).toBe(200)
    const shallow = (await shallowNode.json()) as { txs: string[] }
    expect(Array.isArray(shallow.txs)).toBe(true)

    // IPLD subpath traversal: /ipfs/<blockCid>/txs/0/vin/0/witness/1
    const subTx = await fetch(`${BASE}/ipfs/${blockCid}/txs/0`)
    expect(subTx.status).toBe(200)
    const subTxJson = (await subTx.json()) as { txid: string }
    expect(subTxJson.txid).toBe(txid)

    const subWitness = await fetch(`${BASE}/ipfs/${blockCid}/txs/0/vin/0/witness/1`)
    expect(subWitness.status).toBe(200)
    expect(typeof (await subWitness.json())).toBe('string')

    // HEAD gateway probe (zero body)
    const headCar = await fetch(`${BASE}/ipfs/${blockCid}?format=car`, { method: 'HEAD' })
    expect(headCar.status).toBe(200)
    expect(headCar.headers.get('content-type')).toContain('application/vnd.ipld.car')
    expect(Number(headCar.headers.get('content-length'))).toBeGreaterThan(1000)

    const dirRes = await fetch(`${BASE}/v1`)
    expect(dirRes.status).toBe(200)
    const dir = (await dirRes.json()) as { endpoints: string[] }
    expect(dir.endpoints.some(e => e.includes('/v1/block/:heightOrHashOrCid'))).toBe(true)
  })

  test('DO watchdog (/cdn-cgi/handler/scheduled) and /admin/notify arm SyncCoordinator cleanly', async () => {
    const sched = await fetch(`${BASE}/cdn-cgi/handler/scheduled`)
    expect(sched.status).toBe(200)

    const notify = await fetch(`${BASE}/admin/notify`, { method: 'POST', headers: { authorization: AUTH } })
    expect(notify.status).toBe(200)
    const body = (await notify.json()) as { ok: boolean; armed: boolean; nextAlarm: number }
    expect(body.ok).toBe(true)
    expect(body.armed).toBe(true)
    expect(body.nextAlarm).toBeGreaterThan(Date.now() - 1000)
  })

  test('400/404 validation rejects garbage before touching D1/R2', async () => {
    expect((await fetch(`${BASE}/v1/block/not-a-cid`)).status).toBe(400)
    expect((await fetch(`${BASE}/v1/tx/not-a-txid`)).status).toBe(400)
    expect((await fetch(`${BASE}/v1/cid/badcid`)).status).toBe(400)
    expect((await fetch(`${BASE}/v1/address/zz-not-hex`)).status).toBe(400)
    expect((await fetch(`${BASE}/v1/block/999999999`)).status).toBe(404)
  })

  test('admin auth rejects missing/wrong bearer with 401; /admin/ingest rejects invalid JSON with 400', async () => {
    expect((await fetch(`${BASE}/admin/notify`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${BASE}/admin/notify`, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    expect((await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
      body: '{}',
    })).status).toBe(401)

    const badJson = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: 'this is not json{',
    })
    expect(badJson.status).toBe(400)
  })

  test('meta_stats stays exact across fresh ingest, re-ingest, and tacit-to-empty re-ingest', async () => {
    const statsOf = async () => ((await (await fetch(`${BASE}/v1/latest`)).json()) as {
      stats: { blocks: number; txs: number; vouts: number; unspent_vouts: number }
    }).stats
    const stats0 = await statsOf()
    const prevScript = TEMPLATE_PREVOUT.scriptPubKey.hex
    const prevSats = Math.max(Math.round(TEMPLATE_PREVOUT.value * 1e8), 100_000)
    const ingest = async (height: number, txs: BitcoinTx[], previousHash: string) => {
      const block = makeStrictBlock(height, txs, previousHash)
      const res = await fetch(`${BASE}/admin/ingest`, {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify(block),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as { blockCid: string | null }
    }
    // Fresh tacit block creating unspent vout 5a:0 (spends an untracked outpoint with real raw tx bytes)
    const txA = makeRawTx('99'.repeat(32), 0, prevScript, prevSats, 40_000)
    await ingest(960100, [txA], '00'.repeat(32))
    let s = await statsOf()
    expect(s).toMatchObject({ blocks: stats0.blocks + 1, txs: stats0.txs + 1, vouts: stats0.vouts + 1, unspent_vouts: stats0.unspent_vouts + 1 })

    // Fresh block spending txA:0 → +1 tx, +1 vout, unspent nets to +0 (new vout minus newly-spent prior)
    const txB = makeRawTx(txA.txid, 0, '5120' + 'cd'.repeat(32), 40_000, 30_000)
    await ingest(960201, [txB], '00'.repeat(32))
    s = await statsOf()
    expect(s).toMatchObject({ blocks: stats0.blocks + 2, txs: stats0.txs + 2, vouts: stats0.vouts + 2, unspent_vouts: stats0.unspent_vouts + 1 })
    expect(((await (await fetch(`${BASE}/v1/utxo/${txA.txid}/0`)).json()) as { spent: boolean }).spent).toBe(true)

    // Re-ingest 960201 with a different tx (untracked spend): stale spend mark on txA:0 cleared
    const txC = makeRawTx('88'.repeat(32), 1, '5120' + '22'.repeat(32), prevSats, 20_000)
    await ingest(960201, [txC], '00'.repeat(32))
    s = await statsOf()
    expect(s).toMatchObject({ blocks: stats0.blocks + 2, txs: stats0.txs + 2, vouts: stats0.vouts + 2, unspent_vouts: stats0.unspent_vouts + 2 })
    expect(((await (await fetch(`${BASE}/v1/utxo/${txA.txid}/0`)).json()) as { spent: boolean }).spent).toBe(false)

    // Re-ingesting identical content is idempotent — no double-count
    await ingest(960201, [txC], '00'.repeat(32))
    s = await statsOf()
    expect(s).toMatchObject({ blocks: stats0.blocks + 2, txs: stats0.txs + 2, vouts: stats0.vouts + 2, unspent_vouts: stats0.unspent_vouts + 2 })

    // Re-ingesting as a non-Tacit block deletes the old rows and refreshes counts exactly
    await ingest(960201, [], '00'.repeat(32))
    s = await statsOf()
    expect(s).toMatchObject({ blocks: stats0.blocks + 1, txs: stats0.txs + 1, vouts: stats0.vouts + 1, unspent_vouts: stats0.unspent_vouts + 1 })
  })

  test('100-block local benchmark (ingest 100 blocks: 25 tacit + 75 empty)', async () => {
    const baseHeight = 950000
    const prevScript = TEMPLATE_PREVOUT.scriptPubKey.hex
    const prevSats = Math.max(Math.round(TEMPLATE_PREVOUT.value * 1e8), 100_000)
    let totalCarBytes = 0
    let tacitBlocks = 0
    let prevTacitCid = blockCid
    let previousHash = STRICT_BLOCK.hash.toLowerCase()
    const t0 = performance.now()

    for (let i = 0; i < 100; i++) {
      const height = baseHeight + i
      const hasTacit = i % 4 === 0
      const txs = hasTacit
        ? [makeRawTx(`${height.toString(16).padStart(8, '0')}${'9'.repeat(56)}`.slice(0, 64), 0, prevScript, prevSats, 40_000)]
        : []
      const block = makeStrictBlock(height, txs, previousHash, { time: 1733100000 + i * 600 })
      const res = await fetch(`${BASE}/admin/ingest`, {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify(block),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { blockCid: string | null }
      if (body.blockCid) {
        tacitBlocks++
        const nodeRes = await fetch(`${BASE}/ipfs/${body.blockCid}`)
        const nodeText = await nodeRes.text()
        totalCarBytes += nodeText.length
        const nodeJson = JSON.parse(nodeText) as { parent: string | null; block: number; header: { previous: string } }
        expect(nodeJson.parent).toBe(prevTacitCid)
        expect(nodeJson.block).toBe(tacitBlocks)
        expect(nodeJson.header.previous).toBe(block.previousblockhash)
        prevTacitCid = body.blockCid
      }
      previousHash = block.hash
    }

    const elapsedMs = performance.now() - t0
    console.log(
      `[bench-100] 100 blocks (${tacitBlocks} tacit, ${100 - tacitBlocks} empty) in ${elapsedMs.toFixed(0)}ms ` +
      `(${(elapsedMs / 100).toFixed(1)} ms/block) | R2 CARs: ${(totalCarBytes / 1024).toFixed(1)} KB ` +
      `(${(totalCarBytes / tacitBlocks / 1024).toFixed(1)} KB/tacit-block)`,
    )
    expect(tacitBlocks).toBe(25)

    // Verify cursor pagination works (returns only Tacit blocks, 1 every 4 heights)
    const page = await fetch(`${BASE}/v1/blocks?beforeHeight=${baseHeight + 50}&limit=10`)
    expect(page.status).toBe(200)
    const pageBody = (await page.json()) as { blocks: { height: number; hash: string }[] }
    expect(pageBody.blocks.length).toBe(10)
    expect(pageBody.blocks.every(b => typeof b.hash === 'string')).toBe(true)
    expect(pageBody.blocks[0].height).toBe(baseHeight + 48)
  }, 30_000)

  test('/admin/ingest rejects malformed blocks and /ipfs fails closed on corrupted bytes & deep paths', async () => {
    // Malformed full block (non-hex merkleroot): validateRpcBlock throws → 400
    const badHeader = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        height: 985000, hash: 'ab'.repeat(32), previousblockhash: 'cd'.repeat(32),
        merkleroot: 'zz', version: 0x20000000, bits: '17034219', nonce: 0,
        time: 1734500000, nTx: 1,
        tx: [{ txid: '11'.repeat(32), version: 2, locktime: 0, vin: [], vout: [] }],
      }),
    })
    expect(badHeader.status).toBe(400)

    // Malformed identity (non-hex hash) also fails closed
    const badHash = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        height: 985001, hash: 'xyz', previousblockhash: 'cd'.repeat(32),
        merkleroot: 'cd'.repeat(32), version: 0x20000000, bits: '17034219', nonce: 0,
        time: 1734500000, nTx: 1,
        tx: [{ txid: '12'.repeat(32), version: 2, locktime: 0, vin: [], vout: [] }],
      }),
    })
    expect([400, 500]).toContain(badHash.status)

    // Stripped block whose allTxids length contradicts nTx → 400
    const badStripped = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        block: {
          height: 985002, hash: 'ef'.repeat(32), previousblockhash: 'cd'.repeat(32),
          merkleroot: 'cd'.repeat(32), version: 0x20000000, bits: '17034219', nonce: 0,
          time: 1734500000, nTx: 5, tx: [],
        },
        allTxids: ['13'.repeat(32)],
      }),
    })
    expect(badStripped.status).toBe(400)

    // Stripped non-Tacit marker (backfill-local shape): nTx > 0 with empty tx list is valid
    const strippedNonTacit = await fetch(`${BASE}/admin/ingest`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        height: 985002, hash: 'ef'.repeat(32), previousblockhash: 'cd'.repeat(32),
        merkleroot: 'cd'.repeat(32), version: 0x20000000, bits: '17034219', nonce: 0,
        time: 1734500000, nTx: 5, tx: [],
      }),
    })
    expect(strippedNonTacit.status).toBe(200)
    const strippedBody = (await strippedNonTacit.json()) as { ok: boolean; blockCid: string | null; tacitTxs: number }
    expect(strippedBody).toMatchObject({ ok: true, blockCid: null, tacitTxs: 0 })

    // Invalid JSON shapes fail closed with 400 instead of throwing on `'block' in payload`
    for (const body of ['null', '[]', '1', '"x"', '{"block":null}']) {
      const res = await fetch(`${BASE}/admin/ingest`, {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body,
      })
      expect(res.status).toBe(400)
    }

    // Corrupted R2 bytes for a stored CID fail closed: sha256(bytes) != multihash → 404
    d1Exec(`UPDATE txs SET car_len = car_len - 1 WHERE tx_cid = '${txCid}'`)
    const corrupt = await fetch(`${BASE}/ipfs/${txCid}`)
    expect(corrupt.status).toBe(404)

    // IPLD paths deeper than 16 segments are rejected before traversal → 404
    const deep = await fetch(`${BASE}/ipfs/${blockCid}/${Array.from({ length: 17 }, () => '0').join('/')}`)
    expect(deep.status).toBe(404)
  })
})
