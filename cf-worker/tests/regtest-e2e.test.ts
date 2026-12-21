import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CID } from 'multiformats/cid'
import {
  TacitValidator,
  bytesToHex,
  decodeArchiveCar,
  projectTacitRecords,
  witnessHasTacitMagicHex,
  RAW_CODEC,
  SHA256_CODE,
  LARGE_WITNESS_LINK_BYTES,
} from '../../src/index.ts'

const ROOT = resolve(import.meta.dir, '../..')
const EDGE_DIR = resolve(ROOT, 'out/regtest/edge-cases')
const MANIFEST_PATH = resolve(EDGE_DIR, 'manifest.json')
const FORBIDDEN_KEYS = ['carriers', 'frame', 'opcode', 'canonical']

interface EdgeManifest {
  chain: string
  walletPubkeyHex: string
  heights: number[]
  tacitHeights: number[]
  emptyHeight: number
  expectedIndexedCount: number
  cases: {
    etch: { txid: string; hex: string; height: number; assetId: string }
    xfer: { txid: string; hex: string; height: number; spends: { txid: string; vout: number } }
    largeWitness: { txid: string; hex: string; height: number; scriptBytes: number; witnessHex: string }
    laterInput: { txid: string; hex: string; height: number; vinIndex: number }
    multiEnvelope: { txid: string; hex: string; height: number; inputCount: number; outputCount: number }
    unknownOpcode: { txid: string; hex: string; height: number }
    truncatedPayload: { txid: string; hex: string; height: number }
    badVersion: { txid: string; hex: string; height: number }
    uglyFraming: { txid: string; hex: string; height: number }
    bareMagicTapscriptExcluded: { txid: string; height: number }
    bareMagicOpReturnExcluded: { txid: string; height: number }
    emptyBlockTx: { txid: string; height: number }
  }
}

interface WorkerInstance {
  baseUrl: string
  stop: () => void
}

async function waitForReady(url: string, timeoutMs = 20_000): Promise<void> {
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

async function startIsolatedWorker(port: number, label: string): Promise<WorkerInstance> {
  const cwd = resolve(import.meta.dir, '..')
  const stateDir = join(tmpdir(), `dag-tacit-regtest-${label}-${process.pid}`)
  rmSync(stateDir, { recursive: true, force: true })
  const wranglerBin = Bun.which(resolve(cwd, 'node_modules/.bin/wrangler')) ?? Bun.which('wrangler') ?? `${homedir()}/.yarn/bin/wrangler`
  const env = {
    ...process.env,
    CI: 'true',
    NO_PROXY: '127.0.0.1,localhost',
    http_proxy: '',
    https_proxy: '',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
  }
  const mig = Bun.spawnSync(
    [wranglerBin, 'd1', 'migrations', 'apply', 'dag-tacit-db', '--local', '--persist-to', stateDir],
    { cwd, env },
  )
  if (mig.exitCode !== 0) {
    throw new Error(`D1 migration failed: ${mig.stderr.toString()} ${mig.stdout.toString()}`)
  }
  const proc = Bun.spawn(
    [wranglerBin, 'dev', '--local', '--persist-to', stateDir, '--port', String(port), '--var', 'ADMIN_TOKEN:regtest-secret'],
    { cwd, stdout: 'pipe', stderr: 'pipe', env },
  )
  const baseUrl = `http://127.0.0.1:${port}`
  await waitForReady(`${baseUrl}/health`, 25_000)
  return {
    baseUrl,
    stop: () => {
      proc.kill()
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}

function assertPureRpcJson(value: unknown, label: string): void {
  const json = JSON.stringify(value)
  for (const key of FORBIDDEN_KEYS) {
    expect(json.includes(`"${key}":`), `${label} leaked invented key "${key}"`).toBe(false)
  }
}

let manifest: EdgeManifest

beforeAll(() => {
  if (!existsSync(MANIFEST_PATH)) {
    const gen = Bun.spawnSync([process.execPath, 'scripts/testnet/produce-edge-cases.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ''}`,
      },
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (gen.exitCode !== 0) throw new Error('scripts/testnet/produce-edge-cases.mjs failed')
  }
  manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as EdgeManifest
}, 60_000)

describe('cf-worker regtest E2E (verbosity 3 full prevouts)', () => {
  let worker: WorkerInstance
  const blockCids = new Map<number, string>()

  beforeAll(async () => {
    worker = await startIsolatedWorker(8792, 'verb3')
  }, 45_000)

  afterAll(() => {
    worker?.stop()
  })

  test('ingests blocks A..E from getblock(hash, 3) with exact Tacit-only counts', async () => {
    for (let i = 0; i < manifest.heights.length; i++) {
      const h = manifest.heights[i]
      const rawBlock = JSON.parse(readFileSync(resolve(EDGE_DIR, `blocks-verbosity-3/block-${h}.json`), 'utf8'))
      const res = await fetch(`${worker.baseUrl}/admin/ingest`, {
        method: 'POST',
        headers: { authorization: 'Bearer regtest-secret', 'content-type': 'application/json' },
        body: JSON.stringify(rawBlock),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { ok: boolean; blockCid: string | null; tacitTxs: number }
      expect(body.ok).toBe(true)
      if (h === manifest.emptyHeight) {
        expect(body.blockCid).toBeNull()
        expect(body.tacitTxs).toBe(0)
      } else {
        expect(body.blockCid).toBeTruthy()
        blockCids.set(h, body.blockCid!)
      }
    }

    const health = (await (await fetch(`${worker.baseUrl}/health`)).json()) as {
      syncedHeight: number
      stats: { blocks: number; txs: number; vouts: number }
    }
    expect(health.syncedHeight).toBe(manifest.emptyHeight)
    expect(health.stats.blocks).toBe(manifest.tacitHeights.length)
    expect(health.stats.txs).toBe(manifest.expectedIndexedCount)

    const blocksRes = (await (await fetch(`${worker.baseUrl}/v1/blocks?limit=20`)).json()) as {
      total: number
      blocks: { height: number; block: number; cid: string }[]
    }
    expect(blocksRes.total).toBe(manifest.tacitHeights.length)
    expect(blocksRes.blocks.map(b => b.block)).toEqual([3, 2, 1, 0])
    expect(blocksRes.blocks.every(b => b.height !== manifest.emptyHeight)).toBe(true)
  })

  test('tracks C-ETCH -> C-XFER chained UTXO spend and wallet address outputs', async () => {
    const { etch, xfer } = manifest.cases
    const utxoRes = (await (await fetch(`${worker.baseUrl}/v1/utxo/${etch.txid}/0`)).json()) as {
      spent: boolean
      spent_by_txid?: string
      value: number
      scriptPubKey: { hex: string }
    }
    expect(utxoRes.spent).toBe(true)
    expect(utxoRes.spent_by_txid).toBe(xfer.txid)
    expect(utxoRes.value).toBeCloseTo(0.00000546, 8)
    expect(utxoRes.scriptPubKey.hex).toBe(manifest.walletPubkeyHex)

    const outspends = (await (await fetch(`${worker.baseUrl}/v1/tx/${etch.txid}/outspends`)).json()) as {
      spent: boolean
      txid?: string
    }[]
    expect(outspends).toEqual([{ spent: true, txid: xfer.txid }])

    const addrRes = (await (await fetch(`${worker.baseUrl}/v1/address/${manifest.walletPubkeyHex}?limit=50`)).json()) as {
      txid: string
      vout: number
      spent: boolean
    }[]
    expect(addrRes.some(r => r.txid === etch.txid && r.spent === true)).toBe(true)
    expect(addrRes.some(r => r.txid === xfer.txid && r.spent === false)).toBe(true)
  })

  test('links > 64 KB witness item as raw (0x55) CIDv1 block and resolves exact RPC tx & hex', async () => {
    const { largeWitness } = manifest.cases
    expect(largeWitness.scriptBytes).toBeGreaterThan(LARGE_WITNESS_LINK_BYTES)

    const largeBlockCid = blockCids.get(largeWitness.height)!
    const txNodeJson = (await (await fetch(`${worker.baseUrl}/ipfs/${largeBlockCid}/txs/0`)).json()) as {
      vin: { witness: string[] }[]
    }
    const rawBlobCidStr = txNodeJson.vin[0].witness[1]
    const parsedCid = CID.parse(rawBlobCidStr)
    expect(parsedCid.version).toBe(1)
    expect(parsedCid.code).toBe(RAW_CODEC)
    expect(parsedCid.multihash.code).toBe(SHA256_CODE)

    // Direct raw blob fetch via /ipfs/:cid?format=raw
    const rawResp = await fetch(`${worker.baseUrl}/ipfs/${rawBlobCidStr}?format=raw`)
    expect(rawResp.status).toBe(200)
    expect(rawResp.headers.get('content-type')).toBe('application/octet-stream')
    const rawBytes = new Uint8Array(await rawResp.arrayBuffer())
    expect(rawBytes.length).toBe(largeWitness.scriptBytes)
    expect(bytesToHex(rawBytes)).toBe(largeWitness.witnessHex)

    // Full tx & /hex endpoints resolve the > 64 KB link cleanly with verbosity-3 prevout
    const txResp = await fetch(`${worker.baseUrl}/v1/tx/${largeWitness.txid}`)
    expect(txResp.status).toBe(200)
    const txJson = (await txResp.json()) as {
      hex: string
      vin: { txinwitness: string[]; prevout?: { value: number; scriptPubKey: { hex: string } } }[]
    }
    assertPureRpcJson(txJson, '/v1/tx/largeWitness')
    expect(txJson.vin[0].txinwitness[1]).toBe(largeWitness.witnessHex)
    expect(txJson.vin[0].prevout).toBeDefined()
    expect(txJson.hex).toBe(largeWitness.hex)

    const hexText = await (await fetch(`${worker.baseUrl}/v1/tx/${largeWitness.txid}/hex`)).text()
    expect(hexText).toBe(largeWitness.hex)

    // Block endpoint also resolves the > 64 KB witness cleanly
    const blkJson = (await (await fetch(`${worker.baseUrl}/v1/block/${largeWitness.height}`)).json()) as {
      tx: { txid: string; hex: string; vin: { txinwitness: string[] }[] }[]
    }
    expect(blkJson.tx[0].txid).toBe(largeWitness.txid)
    expect(blkJson.tx[0].hex).toBe(largeWitness.hex)
    expect(blkJson.tx[0].vin[0].txinwitness[1]).toBe(largeWitness.witnessHex)
  })

  test('indexes later-input carrier + bad/ugly envelopes, preserves bitcoind hex, and excludes bare magic traps', async () => {
    const indexedCases = [
      manifest.cases.etch,
      manifest.cases.xfer,
      manifest.cases.largeWitness,
      manifest.cases.laterInput,
      manifest.cases.multiEnvelope,
      manifest.cases.unknownOpcode,
      manifest.cases.truncatedPayload,
      manifest.cases.badVersion,
      manifest.cases.uglyFraming,
    ]

    for (const c of indexedCases) {
      const txResp = await fetch(`${worker.baseUrl}/v1/tx/${c.txid}`)
      expect(txResp.status).toBe(200)
      const txJson = (await txResp.json()) as {
        hex: string
        vin: { prevout?: unknown }[]
      }
      assertPureRpcJson(txJson, `/v1/tx/${c.txid}`)
      expect(txJson.hex).toBe(c.hex)
      expect(txJson.vin.every(v => v.prevout !== undefined)).toBe(true)

      const proofRes = (await (await fetch(`${worker.baseUrl}/v1/tx/${c.txid}/merkle-proof`)).json()) as {
        block_height: number
        merkle: string[]
      }
      expect(proofRes.block_height).toBe(c.height)
      expect(proofRes.merkle.length).toBeGreaterThan(0)
    }

    // Later-input carrier lives on vin[1]
    const laterTx = (await (await fetch(`${worker.baseUrl}/v1/tx/${manifest.cases.laterInput.txid}`)).json()) as {
      vin: { txinwitness: string[] }[]
    }
    expect(laterTx.vin.length).toBe(2)

    // Multi-envelope + multi-output tx exposes all 3 unspent outputs and both Tacit carriers in its CAR
    const multiOutspends = (await (await fetch(`${worker.baseUrl}/v1/tx/${manifest.cases.multiEnvelope.txid}/outspends`)).json()) as {
      spent: boolean
    }[]
    expect(multiOutspends).toEqual([{ spent: false }, { spent: false }, { spent: false }])
    const blockCCid = blockCids.get(manifest.cases.multiEnvelope.height)!
    const decodedC = await decodeArchiveCar(new Uint8Array(await (await fetch(`${worker.baseUrl}/ipfs/${blockCCid}?format=car`)).arrayBuffer()))
    const multiRecs = projectTacitRecords(decodedC).filter(r => r.txid === manifest.cases.multiEnvelope.txid)
    expect(multiRecs.map(r => [r.vin, r.opcodeByte])).toEqual([[0, 0x6d], [1, 0x6e]])

    // Determinism: re-ingesting identical verbosity-3 Block A yields the exact same blockCid
    const blockARaw = JSON.parse(readFileSync(resolve(EDGE_DIR, `blocks-verbosity-3/block-${manifest.tacitHeights[0]}.json`), 'utf8'))
    const reIngest = (await (await fetch(`${worker.baseUrl}/admin/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer regtest-secret', 'content-type': 'application/json' },
      body: JSON.stringify(blockARaw),
    })).json()) as { blockCid: string }
    expect(reIngest.blockCid).toBe(blockCids.get(manifest.tacitHeights[0])!)

    // Bare magic without OP_FALSE OP_IF & OP_RETURN trap & empty-block tx must NOT be indexed
    for (const excluded of [
      manifest.cases.bareMagicTapscriptExcluded.txid,
      manifest.cases.bareMagicOpReturnExcluded.txid,
      manifest.cases.emptyBlockTx.txid,
    ]) {
      expect((await fetch(`${worker.baseUrl}/v1/tx/${excluded}`)).status).toBe(404)
    }
  })

  test('separates archival CAR extraction from downstream TacitValidator inspection', async () => {
    const blockACid = blockCids.get(manifest.tacitHeights[0])!
    const blockDCid = blockCids.get(manifest.tacitHeights[3])!
    const carA = new Uint8Array(await (await fetch(`${worker.baseUrl}/ipfs/${blockACid}?format=car`)).arrayBuffer())
    const carD = new Uint8Array(await (await fetch(`${worker.baseUrl}/ipfs/${blockDCid}?format=car`)).arrayBuffer())

    const decodedA = await decodeArchiveCar(carA)
    const decodedD = await decodeArchiveCar(carD)
    const validator = new TacitValidator()

    const recordsA = projectTacitRecords(decodedA)
    expect(recordsA.length).toBe(2)
    expect(recordsA.every(r => r.status === 'canonical')).toBe(true)
    expect(recordsA.every(r => r.opcodeByte !== null && validator.classifyOpcode(r.opcodeByte).archival === 'assigned-but-unchecked')).toBe(true)
    for (const tx of decodedA.txs) {
      expect(
        validator.verifyMerkleBranch(
          bytesToHex(tx.node.txid),
          tx.node.index,
          tx.node.merkleProof!,
          bytesToHex(decodedA.header!.merkle),
          decodedA.header!.nTx,
        ),
      ).toBe(true)
    }

    const recordsD = projectTacitRecords(decodedD)
    expect(recordsD.length).toBe(4) // unknownOpcode, truncatedPayload, badVersion, uglyFraming
    const unknownRec = recordsD.find(r => r.txid === manifest.cases.unknownOpcode.txid)!
    const truncRec = recordsD.find(r => r.txid === manifest.cases.truncatedPayload.txid)!
    const badVerRec = recordsD.find(r => r.txid === manifest.cases.badVersion.txid)!
    const uglyRec = recordsD.find(r => r.txid === manifest.cases.uglyFraming.txid)!

    const unknownView = validator.inspectPayload(unknownRec.payload!)!
    const truncView = validator.inspectPayload(truncRec.payload!)!
    expect(validator.classifyOpcode(unknownRec.opcodeByte!).archival).toBe('unknown/free')
    expect(unknownView.acceptance.archival).toBe('unknown/free')
    expect(unknownView.operation).toBeNull()
    expect(truncView.descriptor.byte).toBe(0x21)
    expect(truncView.operation).toBeNull()
    expect(badVerRec.frame).toBe('malformed')
    expect(uglyRec.status).toBe('malformed')
  })
})

describe('cf-worker regtest E2E (verbosity 2 probe-only & strict CAR rejection)', () => {
  let worker: WorkerInstance

  beforeAll(async () => {
    worker = await startIsolatedWorker(8793, 'verb2')
  }, 45_000)

  afterAll(() => {
    worker?.stop()
  })

  test('verbosity 2 is valid for probing magic presence but HTTP 400-rejected for deterministic CAR/ingest', async () => {
    const hasMagic = (block: { tx?: { vin?: { txinwitness?: string[] }[] }[] }) =>
      Boolean(block.tx?.some(t => t.vin?.some(v => v.txinwitness?.some(witnessHasTacitMagicHex))))

    for (const h of manifest.tacitHeights) {
      const verb2Block = JSON.parse(readFileSync(resolve(EDGE_DIR, `blocks-verbosity-2/block-${h}.json`), 'utf8'))
      // Probe-only detection succeeds
      expect(hasMagic(verb2Block)).toBe(true)

      // Direct archival ingest of verbosity-2 block fails closed (preserves verbosity-3 CID determinism)
      const res = await fetch(`${worker.baseUrl}/admin/ingest`, {
        method: 'POST',
        headers: { authorization: 'Bearer regtest-secret', 'content-type': 'application/json' },
        body: JSON.stringify(verb2Block),
      })
      expect(res.status).toBe(400)
      const errBody = (await res.json()) as { error: string }
      expect(errBody.error).toContain('Missing verbosity-3')
    }

    // Empty block probe returns false cleanly
    const emptyVerb2 = JSON.parse(readFileSync(resolve(EDGE_DIR, `blocks-verbosity-2/block-${manifest.emptyHeight}.json`), 'utf8'))
    expect(hasMagic(emptyVerb2)).toBe(false)

    // Zero Tacit blocks or txs written from rejected verbosity-2 payloads
    const health = (await (await fetch(`${worker.baseUrl}/health`)).json()) as {
      stats: { blocks: number; txs: number }
    }
    expect(health.stats.blocks).toBe(0)
    expect(health.stats.txs).toBe(0)
  })
})
