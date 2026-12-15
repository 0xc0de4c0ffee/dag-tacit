import { expect, test } from 'bun:test'
import { producerRoot, signedReveal, verifyCarrierBinding, verifyCarrierSignature } from '../scripts/testnet/reveal.mjs'
import { makeBtcWallet } from '../tacit-spec/dapp/bitcoin-taproot-wallet.js'
import { computeKernelMsg, signSchnorr, verifySchnorr } from '../tacit-spec/tests/composition.mjs'
import { pedersenCommit, bytesToPoint, pointToBytes, bigintToBytes32, modN, G } from '../tacit-spec/tests/bulletproofs.mjs'

test('producer run names cannot escape their network namespace', () => {
  for (const name of ['../archive', '/elsewhere', '.', '..', 'x/y', 'x\\y'])
    expect(() => producerRoot(process.cwd(), 'regtest', name)).toThrow('LOCAL_RUN')
  expect(producerRoot(process.cwd(), 'regtest', 'fresh-run')).toEndWith('/out/regtest/fresh-run')
})

test('asset reveal spends the claimed note at vin 1 and binds both prevouts to the taproot signature', () => {
  const calls: unknown[] = []
  const prims = {
    signP2wpkhInput(tx: { inputs: unknown[] }, index: number, value: number) {
      calls.push(['asset', index, value, tx.inputs.length])
      return ['asset-signature']
    },
    signTaprootScriptPathInput(tx: { inputs: { witness: unknown }[] }, prevouts: unknown[], script: unknown, control: unknown) {
      calls.push(['carrier', prevouts, script, control, tx.inputs[1].witness])
      return ['carrier-signature']
    },
  }
  const asset = { txid: 'bb'.repeat(32), vout: 2 }
  const tx = signedReveal(prims, 'aa'.repeat(32), 1046, 'commit-script', 'note-script', 546,
    'envelope', 'control', asset, 2)
  expect(tx.inputs.map((input: { txid: string; vout: number }) => [input.txid, input.vout]))
    .toEqual([['aa'.repeat(32), 0], [asset.txid, 2]])
  expect(tx.outputs).toHaveLength(2)
  expect(tx.inputs[0].witness).toEqual(['carrier-signature'])
  expect(calls).toEqual([
    ['asset', 1, 546, 2],
    ['carrier', [{ value: 1046, script: 'commit-script' }, { value: 546, script: 'note-script' }],
      'envelope', 'control', ['asset-signature']],
  ])
})

test('carrier binding resolves the spent vout, not a hard-coded commit output', () => {
  const prims = {
    tapLeafHash: () => 'leaf',
    tweakedOutputKey: () => ({ Q_xonly: 'key', parity: 0 }),
    TAP_NUMS: 'nums',
    p2trScript: () => Uint8Array.of(0x51),
    controlBlock: () => Uint8Array.of(0xc0),
  }
  const tx = { txid: 'reveal', vin: [{ txid: 'commit', vout: 1, txinwitness: ['', '51', 'c0'] }] }
  const commits = new Map([['commit', { vout: [
    { scriptPubKey: { hex: '00' } }, { scriptPubKey: { hex: '51' } },
  ] }]])
  expect(() => verifyCarrierBinding(prims, commits, tx, 0)).not.toThrow()
  tx.vin[0].vout = 0
  expect(() => verifyCarrierBinding(prims, commits, tx, 0)).toThrow('output key mismatch')
})

test('two-output transfer kernel verifies from captured commitments, not producer openings', () => {
  const input = pointToBytes(pedersenCommit(1000n, 17n))
  const output0 = pointToBytes(pedersenCommit(300n, 23n))
  const output1 = pointToBytes(pedersenCommit(700n, 19n))
  const excess = bytesToPoint(output0).add(bytesToPoint(output1)).add(bytesToPoint(input).negate())
  expect(excess.equals(G.multiply(modN(23n + 19n - 17n)))).toBe(true)
  const asset = new Uint8Array(32).fill(1)
  const outpoints = [{ txid: 'aa'.repeat(32), vout: 0 }]
  const message = computeKernelMsg(asset, outpoints, [output0, output1])
  const signature = signSchnorr(message, bigintToBytes32(modN(23n + 19n - 17n)))
  expect(verifySchnorr(signature, message, pointToBytes(excess).slice(1))).toBe(true)
  expect(verifySchnorr(signature, computeKernelMsg(asset, [{ txid: 'bb'.repeat(32), vout: 0 }],
    [output0, output1]), pointToBytes(excess).slice(1))).toBe(false)
})

test('captured Taproot script signature commits to output and previous output value', () => {
  const { wallet, prims } = makeBtcWallet({
    priv: Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? 4 : 0), hrp: 'bcrt',
    fetchUtxos: async () => [], broadcastTx: async () => '', fetchFeeRate: async () => 1,
  })
  const leaf = prims.encodeEnvelopeScript(wallet.xonly(), Uint8Array.of(0x21))
  const { Q_xonly, parity } = prims.tweakedOutputKey(prims.TAP_NUMS, prims.tapLeafHash(leaf))
  const commitScript = prims.p2trScript(Q_xonly)
  const noteScript = prims.p2wpkhScript(wallet.pub)
  const parentId = 'aa'.repeat(32)
  const signed = signedReveal(prims, parentId, 1046, commitScript, noteScript, 546,
    leaf, prims.controlBlock(prims.TAP_NUMS, parity), undefined, 1)
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  const tx = {
    txid: prims.txid(signed), version: signed.version, locktime: signed.locktime,
    vin: signed.inputs.map(input => ({
      txid: input.txid, vout: input.vout, sequence: input.sequence,
      txinwitness: input.witness.map(hex),
    })),
    vout: signed.outputs.map(output => ({ value: output.value / 1e8, scriptPubKey: { hex: hex(output.script) } })),
  }
  const parents = new Map([[parentId, { vout: [{ value: 1046 / 1e8, scriptPubKey: { hex: hex(commitScript) } }] }]])
  expect(() => verifyCarrierSignature(prims, parents, tx, 0)).not.toThrow()
  expect(() => verifyCarrierSignature(prims, parents, {
    ...tx, vout: [{ ...tx.vout[0], value: 547 / 1e8 }],
  }, 0)).toThrow('invalid Taproot')
  parents.get(parentId)!.vout[0].value = 1047 / 1e8
  expect(() => verifyCarrierSignature(prims, parents, tx, 0)).toThrow('invalid Taproot')
})
