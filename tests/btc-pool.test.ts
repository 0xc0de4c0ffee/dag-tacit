import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sha256 } from '@noble/hashes/sha2'
import type { BitcoinTx } from '../src/common/index.ts'
import { bytesToHex } from '../src/indexer/index.ts'
import { deriveAssetId } from '../src/validator/index.ts'
import { preflightBtcPoolSpend, type SpendPreflightContext } from '../src/validator/index.ts'
import type { PoolSpend } from '../src/validator/wire.ts'
import { preflightShieldHistory, type ShieldHistorySource } from '../src/validator/index.ts'
import { linkTransparentNoteCandidates } from '../src/validator/rules.ts'

describe('BTC-native shielded pool spend preflight', () => {
  const script = Uint8Array.of(0x51)
  const nf = Uint8Array.of(1, ...new Uint8Array(31))
  const spend: PoolSpend = {
    kind: 'spend',
    asset: new Uint8Array(32),
    hAnchor: 856,
    bind: new Uint8Array(36),
    nullifiers: [nf],
    outputs: [{ leaf: nf, pkEph: new Uint8Array(33), ctNote: new Uint8Array(24) }],
    exit: {
      exitVout: 0,
      destSpkHash: sha256(script),
      boundary: { cSecp: new Uint8Array(33), cBjj: new Uint8Array(32), sigma: new Uint8Array(169), bpp: new Uint8Array(591) },
    },
    want: { vout: 1, value: 10n, spkHash: sha256(script) },
    body: new Uint8Array(),
    proof: new Uint8Array(),
  }
  const ctx: SpendPreflightContext = {
    height: 1000,
    root: new Uint8Array(32),
    ancestryAuthenticated: true,
    cryptoAvailable: true,
    inputs: [],
    outputs: [{ value: 0n, scriptPubKey: script }, { value: 10n, scriptPubKey: script }],
    vin0TacitOp: false,
    priorNullifiers: new Set(),
    priorClaimedVouts: new Set(),
    leafCount: 2 ** 32 - 1,
  }
  const run = (s: PoolSpend = spend, c: SpendPreflightContext = ctx) => preflightBtcPoolSpend(s, c).status

  test('window and capacity boundaries; delta never mutates prior sets', () => {
    expect(run()).toBe('proposed')
    expect(run({ ...spend, hAnchor: 999 })).toBe('proposed')
    expect(run({ ...spend, hAnchor: 855 })).toBe('rejected')
    expect(run({ ...spend, hAnchor: 1000 })).toBe('rejected')
    expect(run(spend, { ...ctx, leafCount: 2 ** 32 })).toBe('rejected')
    expect(ctx.priorNullifiers.size).toBe(0)
  })

  test('missing authenticated inputs halt rather than reject', () => {
    for (const patch of [{ height: undefined }, { root: undefined }, { ancestryAuthenticated: false }, { cryptoAvailable: false }])
      expect(run(spend, { ...ctx, ...patch })).toBe('pending')
  })

  test('bind, nullifiers, claims and sats', () => {
    // Wire bind carries the serialized input txid bytes (reversed to display order).
    const bind = new Uint8Array(36); bind[0] = 0xaa; bind[32] = 2
    const boundDisplayTxid = '00'.repeat(31) + 'aa'
    expect(run({ ...spend, bind })).toBe('rejected')
    expect(run({ ...spend, bind: new Uint8Array(35) })).toBe('rejected')
    expect(run({ ...spend, bind }, { ...ctx, inputs: [{ txid: 'aa' + '00'.repeat(31), vout: 2 }] })).toBe('rejected')
    expect(run({ ...spend, bind }, { ...ctx, inputs: [{ txid: boundDisplayTxid, vout: 2 }] })).toBe('proposed')
    expect(run({ ...spend, nullifiers: [nf, nf] })).toBe('rejected')
    expect(run(spend, { ...ctx, priorNullifiers: new Set(['01' + '00'.repeat(31)]) })).toBe('rejected')
    expect(run(spend, { ...ctx, priorClaimedVouts: new Set([1]) })).toBe('rejected')
    expect(run({ ...spend, want: { ...spend.want!, vout: 0 } })).toBe('rejected')
    expect(run(spend, { ...ctx, outputs: [ctx.outputs[0]!, { value: 9n, scriptPubKey: script }] })).toBe('rejected')
    expect(run(spend, { ...ctx, vin0TacitOp: true })).toBe('rejected')
    expect(run({ ...spend, exit: { ...spend.exit!, destSpkHash: new Uint8Array(32) } })).toBe('rejected')
  })
})

describe('native BTC pool pinned local prerequisites', () => {
  const base = new URL('../tacit-spec/dapp/btc-pool/', import.meta.url)
  const expected = {
    vk: {
      name: 'vk.bin',
      bytes: 26823,
      sha256: '81ec8357ff3e27901d27524f0207c464a3fc44dfb08c17caa201a7f027700cdc',
      blake2b512: 'bd1d3ebbdbf29520274c3bf3ffa5b3b34b5c629e49e06ce2c72935f41ddb1d9a0b70ebcea43829bf751b6f159f0952f8f9cebf3716bdfe80909e31ce2fd05b0f',
    },
    params: {
      name: 'params-k13.bin',
      bytes: 524420,
      sha256: '24807dc26cf87ee2700cb330e284f587335cebc1b5784867f60c236d67624bce',
    },
    wasm: {
      name: 'btc_pool_halo2_bg.wasm',
      bytes: 1537745,
      sha256: '9eb5c0402da84378b4b55d8c797ece0aefc4265aeb93725d7942c178b9df65b3',
    },
  } as const
  const manifest = JSON.parse(readFileSync(new URL('pin.json', base), 'utf8')) as Record<string, unknown>

  for (const [key, pin] of Object.entries(expected)) {
    test(`${key} manifest and local artifact match immutable pins`, () => {
      expect(manifest[key]).toBe(pin.name)
      expect(manifest[`${key}_bytes`]).toBe(pin.bytes)
      expect(manifest[`${key}_sha256`]).toBe(pin.sha256)
      const data = readFileSync(new URL(pin.name, base))
      expect(data.byteLength).toBe(pin.bytes)
      expect(createHash('sha256').update(data).digest('hex')).toBe(pin.sha256)
      if (key === 'vk' && 'blake2b512' in pin) {
        expect(manifest.vk_hash).toBe(pin.blake2b512)
        expect(createHash('blake2b512').update(data).digest('hex')).toBe(pin.blake2b512)
      }
    })
  }
})

describe('shield ancestry preflight', () => {
  const hex = (byte: string): string => byte.repeat(64)
  function tx(id: string, opcode: number, body: Uint8Array = new Uint8Array(), parents: string[] = []): BitcoinTx {
    const payload = Uint8Array.from([opcode, ...body])
    const push = payload.length < 76 ? [payload.length] : [0x4c, payload.length]
    const leaf = Buffer.from([32, ...new Uint8Array(32).fill(7), 0xac, 0, 0x63,
      5, 0x54, 0x41, 0x43, 0x49, 0x54, 1, 1, ...push, ...payload, 0x68]).toString('hex')
    return {
      txid: id,
      vin: [{ txid: hex('f'), vout: 0, txinwitness: ['11'.repeat(64), leaf, `c0${'22'.repeat(32)}`] },
        ...parents.map(txid => ({ txid, vout: 0 }))],
      vout: [{ value: 0.001, scriptPubKey: { hex: '51' } }],
    }
  }
  const transfer = (asset: number): Uint8Array => {
    const body = new Uint8Array(32 + 64 + 1 + 41 + 2)
    body.fill(asset, 0, 32)
    body[96] = 1
    return body
  }
  const withSource = (txs: BitcoinTx[], heights: Record<string, number> = {}, network: 'mainnet' | 'signet' = 'mainnet'): ShieldHistorySource => {
    const map = new Map(txs.map(item => [item.txid, item]))
    return {
      network,
      fetchTx: async id => map.get(id) ?? null,
      confirmedHeight: async id => heights[id] ?? null,
    }
  }

  test('latest SPEC §3.10 bars bound and cross-out ancestors at any depth', async () => {
    const bridge = tx(hex('a'), 0x39, Uint8Array.from([...(new Uint8Array(32)), ...transfer(1)]))
    const child = tx(hex('b'), 0x23, transfer(1), [bridge.txid])
    expect(await preflightShieldHistory(child.txid, 0, withSource([child, bridge]))).toEqual({
      status: 'barred', reason: 'bridge-ancestor', outpoint: `${bridge.txid}:0`,
    })
    const crossout = tx(hex('c'), 0x65)
    expect(await preflightShieldHistory(crossout.txid, 0, withSource([crossout]))).toEqual({
      status: 'barred', reason: 'bridge-ancestor', outpoint: `${crossout.txid}:0`,
    })
  })

  test('post-978512 mainnet AMM/farm ancestor barred; missing height and old outputs stay pending', async () => {
    const pool = tx(hex('a'), 0x2d)
    const child = tx(hex('b'), 0x23, transfer(1), [pool.txid])
    const at = (height: number | null, network: 'mainnet' | 'signet' = 'mainnet') =>
      withSource([child, pool], height === null ? {} : { [pool.txid]: height }, network)
    expect((await preflightShieldHistory(child.txid, 0, at(978513))).status).toBe('barred')
    expect((await preflightShieldHistory(child.txid, 0, at(978512))).status).toBe('pending')
    expect((await preflightShieldHistory(child.txid, 0, at(null))).status).toBe('pending')
    expect((await preflightShieldHistory(child.txid, 0, at(978513, 'signet'))).status).toBe('pending')
  })

  test('swap outputs outside vout 1/2 are barred at any height', async () => {
    for (const [id, opcode] of [['d', 0x32], ['e', 0x33]] as const) {
      const swap = tx(hex(id), opcode)
      swap.vout.push(
        { value: 0, scriptPubKey: { hex: '51' } },
        { value: 0, scriptPubKey: { hex: '51' } },
        { value: 0, scriptPubKey: { hex: '51' } },
      )
      const source = withSource([swap], {}, 'signet')
      for (const vout of [0, 3]) {
        expect(await preflightShieldHistory(swap.txid, vout, source)).toEqual({
          status: 'barred', reason: 'swap-output', outpoint: `${swap.txid}:${vout}`,
        })
      }
      expect((await preflightShieldHistory(swap.txid, 1, source)).status).toBe('pending')
    }
  })

  test('missing ancestor and complete etch history never imply a valid shield', async () => {
    const orphan = tx(hex('a'), 0x23, transfer(1), [hex('b')])
    const missing = await preflightShieldHistory(orphan.txid, 0, withSource([orphan]))
    expect(missing.status).toBe('pending')
    expect(missing.reason).toContain('Missing authenticated ancestor')
    const etch = new Uint8Array(80)
    etch[0] = 1; etch[1] = 0x41; etch[2] = 8
    const origin = tx(hex('c'), 0x21, etch)
    const complete = await preflightShieldHistory(origin.txid, 0, withSource([origin]))
    expect(complete.status).toBe('pending')
    expect(complete.reason).toContain('still unchecked')
    origin.vout.push({ value: 0, scriptPubKey: { hex: '51' } })
    expect((await preflightShieldHistory(origin.txid, 1, withSource([origin]))).reason).toContain('output zero')
  })
})

describe('transparent candidate note linking', () => {
  function reveal(payload: Uint8Array, txid: string, inputs: { txid: string; vout: number }[] = [], outputs = 1): BitcoinTx {
    const leaf = Buffer.from([32, ...new Uint8Array(32).fill(7), 0xac, 0, 0x63,
      5, 0x54, 0x41, 0x43, 0x49, 0x54, 1, 1,
      payload.length < 76 ? payload.length : 0x4c,
      ...(payload.length < 76 ? [] : [payload.length]), ...payload, 0x68]).toString('hex')
    return {
      txid,
      vin: [{ txid: 'ff'.repeat(32), vout: 0, txinwitness: ['11'.repeat(64), leaf, `c0${'22'.repeat(32)}`] },
        ...inputs.map(input => ({ ...input, txinwitness: [] }))],
      vout: Array.from({ length: outputs }, () => ({ value: 0.0001, scriptPubKey: { hex: '51' } })),
    }
  }

  function etch(): Uint8Array {
    const payload = new Uint8Array(81)
    payload.set([0x21, 1, 0x41, 8, 2])
    payload.fill(0x55, 5, 37)
    return payload
  }

  function transfer(assetId: Uint8Array, op = 0x23): Uint8Array {
    const payload = new Uint8Array(98 + 41 + 2)
    payload[0] = op
    payload.set(assetId, 1)
    payload[97] = 1
    payload[98] = 2
    payload.fill(0x55, 99, 131)
    return payload
  }

  function atomic(assetId: Uint8Array): Uint8Array {
    const payload = new Uint8Array(99 + 41 + 2)
    payload[0] = 0x26
    payload.set(assetId, 1)
    payload[33] = 1
    payload[98] = 1
    payload[99] = 2
    payload.fill(0x55, 100, 132)
    return payload
  }

  test('SPEC §3.2: note identity and spend edges use txid:vout, never matching commitment bytes', () => {
    const a = 'aa'.repeat(32), b = 'bb'.repeat(32), c = 'cc'.repeat(32)
    const asset = deriveAssetId(a, 0)
    const history = linkTransparentNoteCandidates([
      reveal(etch(), a), reveal(etch(), b),
      reveal(transfer(asset), c, [{ txid: a, vout: 0 }]),
    ])
    expect(history.issues).toEqual([])
    expect(history.notes).toHaveLength(3)
    expect(history.notes[0].commitment).toBe(history.notes[1].commitment)
    expect(history.notes[0].assetId).not.toBe(history.notes[1].assetId)
    expect(history.notes[0].spentBy).toEqual([{ txid: c, vin: 1 }])
    expect(history.notes[1].spentBy).toEqual([])
    expect(history.notes[2].assetId).toBe(bytesToHex(asset))
  })

  test('wrong-asset parent blocks candidate output; missing parent remains pending, not invalid', () => {
    const a = 'aa'.repeat(32), b = 'bb'.repeat(32), c = 'cc'.repeat(32)
    const otherAsset = deriveAssetId(b, 0)
    const wrong = linkTransparentNoteCandidates([reveal(etch(), a), reveal(transfer(otherAsset), c, [{ txid: a, vout: 0 }])])
    expect(wrong.issues[0]?.status).toBe('contradiction')
    expect(wrong.notes).toHaveLength(1)
    expect(wrong.notes[0].spentBy).toEqual([{ txid: c, vin: 1 }])
    const missing = linkTransparentNoteCandidates([reveal(transfer(otherAsset), c, [{ txid: b, vout: 0 }])])
    expect(missing.issues[0]?.status).toBe('pending')
    expect(missing.notes).toHaveLength(1)
  })

  test('atomic trade follows asset_input_count; later BTC funding inputs are not note ancestors', () => {
    const a = 'aa'.repeat(32), c = 'cc'.repeat(32)
    const asset = deriveAssetId(a, 0)
    const history = linkTransparentNoteCandidates([
      reveal(etch(), a),
      reveal(atomic(asset), c, [{ txid: a, vout: 0 }, { txid: 'ff'.repeat(32), vout: 3 }]),
    ])
    expect(history.issues).toEqual([])
    expect(history.notes[0].spentBy).toEqual([{ txid: c, vin: 1 }])
  })

  test('truncated transfer and noncanonical input-zero witness do not invent note births', () => {
    const a = 'aa'.repeat(32)
    const tx = reveal(transfer(deriveAssetId(a, 0)).slice(0, -1), a)
    expect(linkTransparentNoteCandidates([tx]).notes).toEqual([])
    const etchTx = reveal(etch(), a)
    etchTx.vin[0].txinwitness = ['11'.repeat(64), etchTx.vin[0].txinwitness![1]]
    expect(linkTransparentNoteCandidates([etchTx]).notes).toEqual([])
  })

  test('Bitcoin spends are recorded even when the spender has no accepted or known Tacit op', () => {
    const a = 'aa'.repeat(32), c = 'cc'.repeat(32)
    const ordinary: BitcoinTx = {
      txid: c, vin: [{ txid: a, vout: 0, txinwitness: [] }], vout: [],
    }
    const history = linkTransparentNoteCandidates([reveal(etch(), a), ordinary])
    expect(history.notes[0].spentBy).toEqual([{ txid: c, vin: 0 }])
    expect(history.notes).toHaveLength(1)
  })

  test('mint ties asset ID to etch outpoint zero without pretending it spent the etch note', () => {
    const etchId = 'aa'.repeat(32), mintId = 'dd'.repeat(32)
    const payload = new Uint8Array(172)
    payload[0] = 0x24
    payload.set(deriveAssetId(etchId, 0), 1)
    payload.set(Buffer.from(etchId, 'hex'), 33)
    const history = linkTransparentNoteCandidates([reveal(etch(), etchId), reveal(payload, mintId)])
    expect(history.issues).toEqual([])
    expect(history.notes).toHaveLength(2)
    expect(history.notes[0].spentBy).toEqual([])
    payload[1] ^= 1
    const mismatch = linkTransparentNoteCandidates([reveal(payload, mintId)])
    expect(mismatch.notes).toEqual([])
    expect(mismatch.issues[0]?.status).toBe('pending')
  })
})
