import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BitcoinRpcClient, BitcoinBlock } from '../src/common/index.ts'
import { assertRpcNetwork, PUBLIC_SIGNET_CHALLENGE } from '../scripts/blocks/rpc-network.ts'
import { nextFetchedBlock, replayHeight, invalidateCarOutputs } from '../scripts/blocks/fetch-progress.ts'
import { outputRoot } from '../scripts/blocks/output-root.ts'
import { carPathForArgs, resolveFiles } from '../scripts/blocks/blocks-import.ts'
import { captureFullBlocks } from '../scripts/blocks/full-capture.ts'
import {
  buildMerkleBranch,
  computeMerkleRootFromBranch,
  hashDisplayHex,
  hexToBytes,
  serializeBitcoinTx,
  serializeBlockHeader,
  verifyCapturedBlock,
} from '../src/index.ts'
import { loadDotEnv, parseNetworkCli } from '../scripts/utils.ts'

describe('RPC network validation', () => {
  const core = (chain: string, signet_challenge?: string): BitcoinRpcClient => async method => {
    if (method !== 'getblockchaininfo') throw new Error('unexpected RPC method')
    return { chain, signet_challenge }
  }

  test('mainnet and both signet environments use Core chain identity', async () => {
    await expect(assertRpcNetwork(core('main'), 'mainnet')).resolves.toBeUndefined()
    await expect(assertRpcNetwork(core('signet', PUBLIC_SIGNET_CHALLENGE), 'signet')).resolves.toBeUndefined()
    await expect(assertRpcNetwork(core('main'), 'signet')).rejects.toThrow('does not match')
    await expect(assertRpcNetwork(core('signet'), 'mainnet')).rejects.toThrow('does not match')
  })

  test('private challenges cannot be labeled public; testnet maps to Core test', async () => {
    await expect(assertRpcNetwork(core('test'), 'testnet')).resolves.toBeUndefined()
    await expect(assertRpcNetwork(core('signet', '51'), 'signet')).rejects.toThrow('challenge')
    await expect(assertRpcNetwork(core('signet'), 'signet')).rejects.toThrow('challenge')
    await expect(assertRpcNetwork(core('signet', '51'), 'signet')).rejects.toThrow('challenge')
  })
})

describe('fetch progress & safety guards', () => {
  test('ordered fetch commits cannot step over a failed height', () => {
    const completed = new Map<number, { result: string | null; error?: Error }>([
      [102, { result: 'later valid block' }],
      [101, { result: null, error: new Error('RPC unavailable') }],
    ])
    expect(nextFetchedBlock(completed, 100)).toEqual({ kind: 'waiting' })
    completed.set(100, { result: 'first block' })
    expect(nextFetchedBlock(completed, 100)).toEqual({ kind: 'ready', result: 'first block' })
    expect(nextFetchedBlock(completed, 101)).toMatchObject({
      kind: 'failed', error: new Error('RPC unavailable'),
    })
    expect(completed.get(102)?.result).toBe('later valid block')
    expect(nextFetchedBlock(completed, 101).kind).toBe('failed')
  })

  test('fetch refuses unbounded --force before touching raw block captures', () => {
    const run = Bun.spawnSync([process.execPath, 'scripts/blocks/blocks-fetch.ts', '--force'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, BITCOIN_RPC_URL: '' },
    })
    expect(run.exitCode).not.toBe(0)
    expect(new TextDecoder().decode(run.stderr)).toContain('requires explicit --from and --to')
  })
})

describe('outputRoot & env CLI helpers', () => {
  test('mainnet defaults to existing out, while signet must explicitly isolate outputs', () => {
    const repo = resolve('.')
    expect(outputRoot(repo, 'mainnet', undefined)).toBe(resolve(repo, 'out'))
    expect(() => outputRoot(repo, 'signet', undefined)).toThrow('requires DAG_TACIT_OUT')
    expect(outputRoot(repo, 'signet', 'out/signet/private-run')).toBe(resolve(repo, 'out/signet/private-run'))
    expect(outputRoot(repo, 'signet', 'out/signet/public-run')).not.toBe(
      outputRoot(repo, 'mainnet', undefined))
  })

  test('refuses storage outside out and inside archived snapshots', () => {
    const repo = resolve('.')
    for (const target of ['.', '..', '/tmp/elsewhere', 'out/archive', 'out/archive/old']) {
      expect(() => outputRoot(repo, 'signet', target)).toThrow()
    }
    expect(() => outputRoot(repo, 'mainnet', 'out/signet/private-run')).toThrow()
    expect(() => outputRoot(repo, 'signet', 'out/regtest/private-run')).toThrow()
    expect(() => outputRoot(repo, 'signet', 'out/signet')).toThrow()
    expect(() => outputRoot(repo, '../signet', 'out/signet/private-run')).toThrow()
  })

  test('test and testnet share storage and testnet4 is isolated from mainnet', () => {
    expect(outputRoot('.', 'test', 'out/testnet/run')).toBe(outputRoot('.', 'testnet', 'out/testnet/run'))
    expect(() => outputRoot('.', 'mainnet', 'out/testnet4/run')).toThrow()
  })

  test('an existing symlink cannot redirect a run into archive or another network', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dag-output-root-'))
    try {
      mkdirSync(join(repo, 'out', 'archive'), { recursive: true })
      mkdirSync(join(repo, 'out', 'regtest'))
      mkdirSync(join(repo, 'out', 'signet'))
      symlinkSync(join(repo, 'out', 'archive'), join(repo, 'out', 'regtest', 'old'))
      symlinkSync(join(repo, 'out', 'signet'), join(repo, 'out', 'regtest', 'other'))
      for (const name of ['old', 'other'])
        expect(() => outputRoot(repo, 'regtest', `out/regtest/${name}/run`)).toThrow('resolves outside')
      expect(outputRoot(repo, 'regtest', 'out/regtest/new/run')).toBe(join(repo, 'out', 'regtest', 'new', 'run'))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test('loadDotEnv parses quoted/unquoted values, skips comments, and preserves existing env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-dotenv-'))
    const keys = ['TEST_DOTENV_A', 'TEST_DOTENV_B', 'TEST_DOTENV_EXISTING'] as const
    const prev = new Map(keys.map(k => [k, process.env[k]]))
    try {
      for (const k of keys) delete process.env[k]
      process.env.TEST_DOTENV_EXISTING = 'from-shell'
      writeFileSync(join(dir, '.env'), [
        '# Comment line',
        '',
        'TEST_DOTENV_A="quoted-val"',
        "TEST_DOTENV_B='single-val'",
        'TEST_DOTENV_EXISTING=should-not-overwrite',
      ].join('\n'))
      loadDotEnv(dir)
      expect(process.env.TEST_DOTENV_A).toBe('quoted-val')
      expect(process.env.TEST_DOTENV_B).toBe('single-val')
      expect(process.env.TEST_DOTENV_EXISTING).toBe('from-shell')
    } finally {
      for (const [k, v] of prev) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('parseNetworkCli resolves isolated non-mainnet roots under repo without touching mainnet out/', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dag-cli-'))
    try {
      const signetCli = parseNetworkCli(['--signet', '--rpc-url', 'http://127.0.0.1:38332'], repo)
      expect(signetCli.network).toBe('signet')
      expect(signetCli.dataRoot).toBe(join(repo, 'out', 'signet', 'default'))
      expect(signetCli.config.bitcoinRpcUrl).toBe('http://127.0.0.1:38332')

      const testnetCli = parseNetworkCli(['--testnet', '--out', 'out/testnet/ci-run'], repo)
      expect(testnetCli.network).toBe('testnet')
      expect(testnetCli.dataRoot).toBe(join(repo, 'out', 'testnet', 'ci-run'))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('IPFS CAR import selection', () => {
  const tmpRoot = () => join(tmpdir(), `dag-tacit-import-${Date.now()}-${Math.random().toString(16).slice(2)}`)

  function writeIndex(root: string): void {
    const dir = join(root, 'out', 'car')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      blocks: [{ file: 'blocks/dag-tacit-0-948242.car', btc_from: 948242, btc_to: 948242 }],
      range: [{ file: 'range/dag-tacit-0-544-948242-949069.car', btc_from: 948242, btc_to: 949069 }],
      daily: [{ file: 'daily/2026-05-12/dag-tacit-514-544-949015-949069.car', day: '2026-05-12' }]
    }))
  }

  test('resolves block CAR path', () => {
    const root = tmpRoot()
    writeIndex(root)
    expect(carPathForArgs(new Map([['--block', '948242']]), [], root)).toBe(join(root, 'out', 'car', 'blocks', 'dag-tacit-0-948242.car'))
    expect(carPathForArgs(new Map([['-b', '948242']]), [], root)).toBe(join(root, 'out', 'car', 'blocks', 'dag-tacit-0-948242.car'))
    expect(carPathForArgs(new Map(), ['block', '948242'], root)).toBe(join(root, 'out', 'car', 'blocks', 'dag-tacit-0-948242.car'))
  })

  test('resolves range CAR path', () => {
    const root = tmpRoot()
    writeIndex(root)
    expect(carPathForArgs(new Map([['--range', '948242']]), ['949069'], root)).toBe(join(root, 'out', 'car', 'range', 'dag-tacit-0-544-948242-949069.car'))
    expect(carPathForArgs(new Map([['-r', '948242-948245']]), [], root)).toBe(join(root, 'out', 'car', 'range', 'dag-tacit-0-544-948242-949069.car'))
    expect(carPathForArgs(new Map(), ['range', '948242-948245'], root)).toBe(join(root, 'out', 'car', 'range', 'dag-tacit-0-544-948242-949069.car'))
  })

  test('resolves a single daily CAR path', () => {
    const root = tmpRoot()
    writeIndex(root)
    const file = join(root, 'out', 'car', 'daily', '2026-05-12', 'dag-tacit-514-544-949015-949069.car')
    expect(carPathForArgs(new Map([['--day', '2026-05-12']]), [], root)).toBe(file)
    expect(carPathForArgs(new Map([['-d', '2026-05-12']]), [], root)).toBe(file)
    expect(carPathForArgs(new Map(), ['day', '2026-05-12'], root)).toBe(file)
  })

  test('resolves batch block CAR paths with --from and --to', async () => {
    const root = tmpRoot()
    const dir = join(root, 'out', 'car')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      blocks: [
        { file: 'blocks/dag-tacit-0-948242.car', btc_from: 948242, btc_to: 948242 },
        { file: 'blocks/dag-tacit-1-948247.car', btc_from: 948247, btc_to: 948247 },
        { file: 'blocks/dag-tacit-2-948248.car', btc_from: 948248, btc_to: 948248 }
      ]
    }))
    const files = await resolveFiles(new Map([['--from', '948242'], ['--to', '948247']]), [], root)
    expect(files).toEqual([
      join(root, 'out', 'car', 'blocks', 'dag-tacit-0-948242.car'),
      join(root, 'out', 'car', 'blocks', 'dag-tacit-1-948247.car')
    ])
  })

  test('rejects ambiguous daily CAR selection', () => {
    const root = tmpRoot()
    const dir = join(root, 'out', 'car')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ daily: [
      { file: 'daily/2026-05-12/a.car', day: '2026-05-12' },
      { file: 'daily/2026-05-12/b.car', day: '2026-05-12' }
    ] }))
    expect(() => carPathForArgs(new Map([['--day', '2026-05-12']]), [], root)).toThrow('Expected exactly one daily CAR, found 2')
  })
})

describe('full block capture', () => {
  const hex = (byte: string) => byte.repeat(32)
  function buildTx(options: {
    coinbase?: boolean
    prevTxid?: string
    prevVout?: number
    outputSats: number
    outputScriptHex: string
  }): BitcoinBlock['tx'][number] {
    const coinbase = options.coinbase ?? false
    const script = coinbase ? '0100' : ''
    const normalized = {
      version: coinbase ? 1 : 2,
      locktime: 0,
      vin: [{
        txid: coinbase ? new Uint8Array(32) : hexToBytes(options.prevTxid!),
        vout: coinbase ? 0xffffffff : options.prevVout!,
        sig: hexToBytes(script),
        sequence: coinbase ? 0xffffffff : 0xfffffffd,
        witness: [],
      }],
      vout: [{ value: options.outputSats, pubkey: hexToBytes(options.outputScriptHex) }],
    }
    const raw = serializeBitcoinTx(normalized)
    const txid = hashDisplayHex(raw)
    return {
      txid,
      hash: txid,
      hex: Buffer.from(raw).toString('hex'),
      version: normalized.version,
      locktime: 0,
      size: raw.length,
      weight: raw.length * 4,
      vin: [coinbase
        ? { coinbase: script, sequence: 0xffffffff }
        : { txid: options.prevTxid!, vout: options.prevVout!, sequence: 0xfffffffd }],
      vout: [{ n: 0, value: options.outputSats / 1e8, scriptPubKey: { hex: options.outputScriptHex } }],
    }
  }
  function block(height: number, parent: string): BitcoinBlock {
    const tx = [
      buildTx({ coinbase: true, outputSats: 5_000_000_000, outputScriptHex: '51' }),
      buildTx({ prevTxid: hex('c1'), prevVout: 0, outputSats: 100_000_000, outputScriptHex: '51' }),
    ]
    const txids = tx.map(item => item.txid)
    const merkleroot = computeMerkleRootFromBranch(txids[0]!, 0, buildMerkleBranch(txids, 0).branch)
    const fields = {
      version: 1,
      previousblockhash: parent,
      merkleroot,
      time: 1700000000 + height,
      bits: '207fffff',
      nonce: 1,
    }
    return {
      height,
      hash: hashDisplayHex(serializeBlockHeader(fields)),
      previousblockhash: parent,
      merkleroot,
      version: fields.version,
      bits: fields.bits,
      nonce: fields.nonce,
      time: fields.time,
      nTx: tx.length,
      tx,
    }
  }
  function fake(blocks: BitcoinBlock[]): BitcoinRpcClient {
    return async (method, params = []) => {
      const height = method === 'getblockhash'
        ? Number(params[0]) : blocks.find(b => b.hash === params[0])?.height
      const found = blocks.find(b => b.height === height)
      if (!found) throw new Error('unknown height')
      return method === 'getblockhash' ? found.hash
        : params[1] === 1 ? { tx: found.tx.map(tx => tx.txid) } : found
    }
  }

  test('full capture retains coinbase, ordinary spends, positions, and manifest without overwrite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
    try {
      const b1 = block(1, hex('00'))
      const blocks = [b1, block(2, b1.hash)]
      const result = await captureFullBlocks(fake(blocks), dir, 'signet', 1, 2, { verifyRaw: false })
      expect(result.hashes).toEqual(blocks.map(b => b.hash))
      expect(result.rawVerified).toBe(false)
      const captured = JSON.parse(readFileSync(join(dir, 'bitcoin-blocks/2.json'), 'utf8'))
      expect(captured.tx.map((tx: { tx_index: number }) => tx.tx_index)).toEqual([0, 1])
      expect(captured.tx[1].vin[0].prevout).toBeUndefined()
      expect(() => readFileSync(join(dir, 'bitcoin-blocks/manifest.json'))).not.toThrow()
      await expect(captureFullBlocks(fake(blocks), dir, 'signet', 1, 2, { verifyRaw: false })).rejects.toThrow('manifest')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('rejects mismatched RPC transaction ordering without publishing evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
    try {
      const b = block(1, hex('00'))
      const source = fake([b])
      const rpc: BitcoinRpcClient = async (method, params) =>
        method === 'getblock' && params?.[1] === 1
          ? { tx: [b.tx[1].txid, b.tx[0].txid] } : source(method, params)
      await expect(captureFullBlocks(rpc, dir, 'signet', 1, 1, { verifyRaw: false })).rejects.toThrow('ordering')
      expect(existsSync(join(dir, 'bitcoin-blocks/manifest.json'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('rejects malformed coinbase and ordinary inputs', async () => {
    for (const mutate of [
      (b: BitcoinBlock) => { b.tx[0].vin[0].coinbase = '0' },
      (b: BitcoinBlock) => { b.tx[1].vin[0].coinbase = '0100' },
      (b: BitcoinBlock) => { b.tx[1].vin[0].sequence = 0x100000000 },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
      try {
        const b = block(1, hex('00'))
        mutate(b)
        await expect(captureFullBlocks(fake([b]), dir, 'signet', 1, 1, { verifyRaw: false })).rejects.toThrow()
        expect(existsSync(join(dir, 'bitcoin-blocks/manifest.json'))).toBe(false)
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }
  })

  test('reorg after writing retains partial block and omits manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
    try {
      const b = block(1, hex('00'))
      const source = fake([b])
      let calls = 0
      const rpc: BitcoinRpcClient = async (method, params) =>
        method === 'getblockhash' && ++calls === 3 ? hex('ff') : source(method, params)
      await expect(captureFullBlocks(rpc, dir, 'signet', 1, 1, { verifyRaw: false })).rejects.toThrow('Chain changed')
      expect(existsSync(join(dir, 'bitcoin-blocks/1.json'))).toBe(true)
      expect(existsSync(join(dir, 'bitcoin-blocks/manifest.json'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('rejects unsafe terminal height before creating a destination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
    try {
      await expect(captureFullBlocks(fake([]), dir, 'signet', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))
        .rejects.toThrow('bounded')
      expect(existsSync(join(dir, 'bitcoin-blocks'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('broken parent link leaves partial evidence but no complete manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-full-capture-'))
    try {
      const first = block(1, hex('00'))
      const broken = block(2, hex('ff'))
      await expect(captureFullBlocks(fake([first, broken]), dir, 'signet', 1, 2, { verifyRaw: false }))
        .rejects.toThrow('parent link')
      expect(existsSync(join(dir, 'bitcoin-blocks/1.json'))).toBe(true)
      expect(existsSync(join(dir, 'bitcoin-blocks/manifest.json'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('overlapping captures reserve the run before either asynchronous writer can collide', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capture-race-'))
    try {
      const first = block(1, hex('00'))
      const winner = captureFullBlocks(fake([first]), dir, 'regtest', 1, 1, { verifyRaw: false })
      let calls = 0
      await expect(captureFullBlocks(async () => { calls++; throw new Error('unexpected RPC') }, dir, 'regtest', 2, 2)).rejects.toThrow()
      expect(calls).toBe(0)
      expect((await winner).hashes).toEqual([first.hash])
      expect(JSON.parse(readFileSync(join(dir, 'bitcoin-blocks/1.json'), 'utf8')).hash).toBe(first.hash)
      expect(existsSync(join(dir, 'bitcoin-blocks/2.json'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('raw capture verification', () => {
  const sha256d = (b: Uint8Array): Uint8Array => {
    const a = createHash('sha256').update(b).digest()
    return new Uint8Array(createHash('sha256').update(a).digest())
  }
  const le32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }
  const le64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b }
  const cat = (...parts: Uint8Array[]) => Buffer.concat(parts)
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
  const display = (b: Uint8Array) => hex(Uint8Array.from(b).reverse())

  function mineBlock(timestamp = 1700000000, nonceStart = 0, previousblockhash = '00'.repeat(32)): BitcoinBlock {
    const tx = cat(
      le32(1), Uint8Array.of(1), new Uint8Array(32), le32(0xffffffff),
      Uint8Array.of(1, 0), le32(0xffffffff),
      Uint8Array.of(1), le64(5000000000n), Uint8Array.of(1, 0x51),
      le32(0),
    )
    const txid = sha256d(tx)
    const merkle = txid
    const bits = 0x207fffff
    const target = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn
    const header = new Uint8Array(80)
    const view = new DataView(header.buffer)
    view.setInt32(0, 1, true)
    header.set(Buffer.from(previousblockhash, 'hex').reverse(), 4)
    header.set(merkle, 36)
    view.setUint32(68, timestamp, true)
    view.setUint32(72, bits, true)
    let nonce = nonceStart
    for (;;) {
      view.setUint32(76, nonce, true)
      const h = sha256d(header)
      if (BigInt('0x' + display(h)) <= target) break
      if (++nonce > 0xffffffff) throw new Error('no nonce found')
    }
    return {
      height: 1, hash: display(sha256d(header)), previousblockhash,
      merkleroot: display(merkle), bits: '207fffff', version: 1, nonce, time: timestamp,
      nTx: 1,
      tx: [{ txid: display(txid), hex: hex(tx), version: 1, locktime: 0, vin: [{ coinbase: '00', sequence: 0xffffffff }], vout: [{ n: 0, value: 50, scriptPubKey: { hex: '51' } }] } as BitcoinBlock['tx'][number]],
    }
  }

  test('verifyCapturedBlock locally checks header, PoW, linkage, merkle and txid order', () => {
    const block = mineBlock()
    const result = verifyCapturedBlock(block, undefined, 'regtest')
    expect(result.hash).toBe(block.hash)
    expect(result.txCount).toBe(1)
    expect(() => verifyCapturedBlock({ ...block, merkleroot: '11'.repeat(32) }, undefined, 'regtest')).toThrow()
    expect(() => verifyCapturedBlock({ ...block, hash: '22'.repeat(32) }, undefined, 'regtest')).toThrow()
    expect(() => verifyCapturedBlock({ ...block, previousblockhash: '33'.repeat(32) }, '44'.repeat(32), 'regtest')).toThrow()
  })

  test('mainnet PoW limit rejects a regtest-difficulty target', () => {
    const block = mineBlock()
    expect(() => verifyCapturedBlock(block, undefined, 'mainnet')).toThrow('PoW limit')
  })

  test('public signet genesis verifies with omitted parent; integer wrapping is rejected', () => {
    const txid = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b'
    const coinbase = '04ffff001d010445' + Buffer.from('The Times 03/Jan/2009 Chancellor on brink of second bailout for banks').toString('hex')
    const script = '4104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac'
    const block: BitcoinBlock = {
      height: 0, hash: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
      time: 1598918400, nonce: 52613770, bits: '1e0377ae', version: 1, merkleroot: txid,
      tx: [{ txid, hex: '0100000001' + '00'.repeat(32) + 'ffffffff4d' + coinbase + 'ffffffff0100f2052a0100000043' + script + '00000000',
        version: 1, locktime: 0, vin: [{ coinbase, sequence: 0xffffffff }], vout: [{ value: 50, n: 0, scriptPubKey: { hex: script } }] }],
    }
    expect(verifyCapturedBlock(block, undefined, 'signet').hash).toBe(block.hash)
    for (const fields of [{ height: 1 }, { time: block.time + 2 ** 32 }, { nonce: block.nonce! + 2 ** 32 }, { version: 1 + 2 ** 32 }])
      expect(() => verifyCapturedBlock({ ...block, ...fields }, undefined, 'signet')).toThrow('header fields')
  })

  test('unchanged raw bytes cannot authenticate a different RPC witness or output', () => {
    const block = mineBlock()
    block.tx[0].vin[0].txinwitness = ['00']
    expect(() => verifyCapturedBlock(block, undefined, 'regtest')).toThrow('witness')
    delete block.tx[0].vin[0].txinwitness
    block.tx[0].vout[0].value = 49
    expect(() => verifyCapturedBlock(block, undefined, 'regtest')).toThrow('field mismatch')
  })

  test('serialized transaction size, weight, wtxid and block count bind RPC metadata', () => {
    const block = mineBlock()
    const tx = block.tx[0]
    const size = tx.hex!.length / 2
    tx.size = size
    tx.weight = size * 4
    tx.hash = tx.txid
    tx.tx_index = 0
    expect(verifyCapturedBlock(block, undefined, 'regtest').txCount).toBe(1)
    for (const [field, value] of [
      ['size', size + 1], ['weight', size * 4 + 1],
      ['hash', '11'.repeat(32)], ['tx_index', 1],
    ] as const) {
      const changed = { ...block, tx: [{ ...tx, [field]: value }] }
      expect(() => verifyCapturedBlock(changed, undefined, 'regtest')).toThrow('metadata mismatch')
    }
    expect(() => verifyCapturedBlock({ ...block, nTx: 2 }, undefined, 'regtest')).toThrow('count mismatch')
  })

  test('offline verification rejects gaps and mismatched JSON heights in linked blocks', () => {
    const root = mkdtempSync(join(tmpdir(), 'capture-range-'))
    try {
      const dir = join(root, 'bitcoin-blocks'); mkdirSync(dir)
      const first = mineBlock(); const next = mineBlock(first.time + 1, 0, first.hash)
      const manifest = (last: number) => writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ network: 'regtest', first: 1, last, hashes: [first.hash, next.hash] }))
      const run = () => Bun.spawnSync([process.execPath, 'scripts/blocks/verify-capture.ts', root])
      writeFileSync(join(dir, '1.json'), JSON.stringify(first)); writeFileSync(join(dir, '3.json'), JSON.stringify({ ...next, height: 3 }))
      manifest(3); expect(run().stderr.toString()).toContain('range mismatch')
      renameSync(join(dir, '3.json'), join(dir, '2.json')); manifest(2)
      expect(run().stderr.toString()).toContain('declared height mismatch')
      writeFileSync(join(dir, '2.json'), JSON.stringify({ ...next, height: 2 })); expect(run().exitCode).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

test('sparse captures resume from a confirmed ancestor beyond the reorg window', async () => {
  const blocks = [100, 120, 140, 160, 180, 200].map(height => ({ height, hash: String(height) }))
  const chain = async (height: number) => height <= 120 ? String(height) : 'changed'
  expect(await replayHeight(blocks, 90, 210, 2, chain)).toBe(121)
  expect(await replayHeight(blocks, 90, 140, 2, chain)).toBe(121)
  expect(await replayHeight(blocks, 90, 210, 2, async () => 'changed')).toBe(90)
  await expect(replayHeight(blocks, 90, 210, 2, async () => { throw new Error('offline') })).rejects.toThrow('offline')
})

test('rollback removes overlapping range and daily CARs even without a current index', () => {
  const root = mkdtempSync(join(tmpdir(), 'dag-rollback-'))
  try {
    const day = join(root, 'daily', '2026-12-20')
    mkdirSync(day, { recursive: true })
    mkdirSync(join(root, 'range'))
    const stale = ['index.json', 'range/index.json', 'range/dag-tacit-0-2-100-200.car', 'daily/2026-12-20/dag-tacit-2-200.car']
    const kept = ['range/dag-tacit-0-1-100-150.car', 'daily/2026-12-20/other.car']
    for (const file of [...stale, ...kept]) writeFileSync(join(root, file), 'fixture')
    invalidateCarOutputs(root, 200)
    for (const file of stale) expect(existsSync(join(root, file))).toBe(false)
    for (const file of kept) expect(existsSync(join(root, file))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
