#!/usr/bin/env bun
// Local-testnet dataset producer: one real C-ETCH followed by chained C-XFER
// reveals, packed 10-per-block across 100 mined blocks (1,000 Tacit reveals),
// then full-block capture + DAG/CAR. Kept out of src/, never run on mainnet.
//
// Config (env):
//   LOCAL_RUN=<name>          output run directory (required for reproducibility)
//   DATASET_BLOCKS=100        captured blocks
//   DATASET_PER_BLOCK=10      Tacit reveals per block (100 x 10 = 1000)
//   DATASET_LITE=1            smoke only (blocks=2, perBlock=2)
//
// Each transfer spends the previous note as a single full-amount output, so the
// blinding chain and kernel excess stay consistent. Proofs are verified by
// scripts/testnet/verify-etch.mjs; this is not consensus acceptance.
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { startLocalTestnet } from './core.mjs'
import { makeBtcWallet } from '../../tacit-spec/dapp/bitcoin-taproot-wallet.js'
import * as cx from '../../tacit-spec/tests/composition.mjs'
import { bpRangeAggProve, pointToBytes, modN, bigintToBytes32 } from '../../tacit-spec/tests/bulletproofs.mjs'
import { captureFullBlocks } from '../blocks/full-capture.ts'

import { producerRoot, signedReveal } from './reveal.mjs'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const CHAIN = 'regtest'
const LITE = process.env.DATASET_LITE === '1'
const RUN = process.env.LOCAL_RUN || `dataset-${LITE ? 'lite' : 'full'}-2026-12-08`
const RUN_DIR = producerRoot(ROOT, CHAIN, RUN)
const BLOCKS = LITE ? 2 : Number(process.env.DATASET_BLOCKS || 100)
const PER_BLOCK = LITE ? 2 : Number(process.env.DATASET_PER_BLOCK || 10)
if (!Number.isSafeInteger(BLOCKS) || BLOCKS < 1 || !Number.isSafeInteger(PER_BLOCK) || PER_BLOCK < 1)
  throw new Error('DATASET_BLOCKS / DATASET_PER_BLOCK must be positive integers')
const PRIV = Uint8Array.from(Array(32).fill(0).map((_, i) => (i === 31 ? 4 : 0)))
const DUST = 546
const AMOUNT = 1000n
const BLOCKS_NEEDED = BLOCKS * PER_BLOCK
const FUND_BLOCKS = BLOCKS_NEEDED + 101
const anchorFor = (txid, vout) => {
  const b = new Uint8Array(36)
  b.set(Uint8Array.from(Buffer.from(txid, 'hex')).reverse(), 0)
  new DataView(b.buffer).setUint32(32, vout, true)
  return b
}

const core = await startLocalTestnet(RUN_DIR, { chain: CHAIN })
const rpc = core.rpc
try {
  const wallet = makeBtcWallet({
    priv: PRIV, hrp: 'bcrt',
    fetchUtxos: async () => { throw new Error('not used in dataset producer') },
    broadcastTx: hex => rpc('sendrawtransaction', [hex]),
    fetchFeeRate: async () => 1,
  })
  const { prims } = wallet
  const address = wallet.wallet.address()
  console.log(`[dataset] funding ${FUND_BLOCKS} blocks to ${address}`)
  const mined = await rpc('generatetoaddress', [FUND_BLOCKS, address])
  if (!Array.isArray(mined) || mined.length !== FUND_BLOCKS) throw new Error('Funding mining failed')

  // One mature coinbase per commitment.
  const scan = await rpc('scantxoutset', ['start', [`addr(${address})`]])
  const mature = []
  for (const u of scan.unspents) {
    const out = await rpc('gettxout', [u.txid, u.vout])
    if (out && Number(out.confirmations) >= 100)
      mature.push({ txid: u.txid, vout: u.vout, value: Math.round(u.amount * 1e8), scriptpubkey: String(u.scriptPubKey).toLowerCase() })
  }
  if (mature.length < BLOCKS_NEEDED) throw new Error(`Need ${BLOCKS_NEEDED} mature UTXOs, have ${mature.length}`)
  console.log(`[dataset] ${mature.length} mature UTXOs`)

  let utxoIndex = 0
  const commitReveal = async (payload, assetInput) => {
    const picked = [mature[utxoIndex++]]
    const envelopeScript = prims.encodeEnvelopeScript(wallet.wallet.xonly(), payload)
    const leaf = prims.tapLeafHash(envelopeScript)
    const { Q_xonly, parity } = prims.tweakedOutputKey(prims.TAP_NUMS, leaf)
    const commitSpk = prims.p2trScript(Q_xonly)
    const changeSpk = prims.p2wpkhScript(wallet.wallet.pub)
    const controlBlock = prims.controlBlock(prims.TAP_NUMS, parity)
    const commitFee = 500
    const commitValue = DUST + 500
    const change = picked[0].value - commitValue - commitFee
    if (change < DUST) throw new Error('Insufficient sats for commit')
    const commitTx = {
      version: 2, locktime: 0,
      inputs: picked.map(u => ({ txid: u.txid, vout: u.vout, sequence: 0xfffffffd, witness: [] })),
      outputs: [{ value: commitValue, script: commitSpk }, { value: change, script: changeSpk }],
    }
    prims.signCommitInputs(commitTx, picked, changeSpk)
    const commitTxid = prims.txid(commitTx)
    await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(commitTx))])
    const revealTx = signedReveal(prims, commitTxid, commitValue, commitSpk, changeSpk, DUST,
      envelopeScript, controlBlock, assetInput, 1)
    const revealTxid = prims.txid(revealTx)
    await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(revealTx))])
    return { commitTxid, revealTxid }
  }

  const captureFrom = Number(await rpc('getblockcount')) + 1
  const openings = []
  // 1) The etch.
  const etchAnchor = anchorFor(mature[utxoIndex].txid, mature[utxoIndex].vout)
  const etchBlinding = cx.deriveEtchBlinding(PRIV, etchAnchor)
  const etchEnc = cx.encryptAmount(AMOUNT, cx.deriveEtchAmountKeystream(PRIV, etchAnchor))
  const { proof: etchProof, commitments: etchCommits } = bpRangeAggProve([AMOUNT], [etchBlinding])
  const etchPayload = cx.encodeCEtchPayload({
    ticker: 'tTST', decimals: 8, commitment: pointToBytes(etchCommits[0]),
    rangeproof: etchProof, encryptedAmount: etchEnc, mintAuthority: wallet.wallet.xonly(),
  })
  const etch = await commitReveal(etchPayload)
  const assetId = cx.assetIdFor(etch.revealTxid, 0)
  let prevBlinding = etchBlinding
  let prevOutpoint = { txid: etch.revealTxid, vout: 0 }
  let reveals = 1
  openings.push({ kind: 'etch', txid: etch.revealTxid, vout: 0, amount: AMOUNT.toString(),
    blinding: etchBlinding.toString(), assetId: Buffer.from(assetId).toString('hex') })
  console.log(`[dataset] etch ${etch.revealTxid} asset=${Buffer.from(assetId).toString('hex')}`)

  // 2) Chained transfers, 10 per mined block.
  for (let block = 0; block < BLOCKS; block++) {
    const inBlock = block === 0 ? PER_BLOCK - 1 : PER_BLOCK
    for (let i = 0; i < inBlock; i++) {
      const u = mature[utxoIndex]
      const anchor = anchorFor(u.txid, u.vout)
      const outBlinding = cx.deriveChangeBlinding(PRIV, anchor, 0)
      const enc = cx.encryptAmount(AMOUNT, cx.deriveAmountKeystreamSelf(PRIV, anchor, 0))
      const { proof, commitments } = bpRangeAggProve([AMOUNT], [outBlinding])
      const commitment = pointToBytes(commitments[0])
      const excess = modN(outBlinding - prevBlinding)
      const kernelSig = cx.signSchnorr(
        cx.computeKernelMsg(assetId, [prevOutpoint], [commitment]), bigintToBytes32(excess))
      const payload = cx.encodeCXferPayload({
        assetId, kernelSig, outputs: [{ commitment, encryptedAmount: enc }], rangeproof: proof,
      })
      const xfer = await commitReveal(payload, prevOutpoint)
      const input = prevOutpoint
      prevBlinding = outBlinding
      prevOutpoint = { txid: xfer.revealTxid, vout: 0 }
      openings.push({ kind: 'xfer', txid: xfer.revealTxid, vout: 0, amount: AMOUNT.toString(),
        blinding: outBlinding.toString(), input })
      reveals++
    }
    await rpc('generatetoaddress', [1, address])
    if ((block + 1) % 10 === 0 || block + 1 === BLOCKS)
      console.log(`[dataset] block ${block + 1}/${BLOCKS}, reveals ${reveals}`)
  }

  const tip = Number(await rpc('getblockcount'))
  const manifest = await captureFullBlocks(rpc, RUN_DIR, CHAIN, captureFrom, tip)
  writeFileSync(resolve(RUN_DIR, 'openings.json'), JSON.stringify(openings, null, 2) + '\n')
  console.log(`[dataset] captured ${manifest.hashes.length} blocks (${captureFrom}..${tip}), reveals ${reveals}`)

  const credential = await core.cookie()
  const env = {
    ...process.env,
    BITCOIN_NETWORK: CHAIN, START_HEIGHT: String(captureFrom),
    BITCOIN_RPC_URL: `http://${credential}@127.0.0.1:${core.rpcPort}`,
    DAG_TACIT_OUT: `out/${CHAIN}/${RUN}`,
  }
  for (const [script, extra] of [
    ['scripts/blocks/blocks-fetch.ts', ['--from', String(captureFrom), '--to', String(tip)]],
    ['scripts/blocks/blocks-dag.ts', ['--from', String(captureFrom), '--to', String(tip), '--strict-source', '--force', '--no-debug']],
    ['scripts/blocks/blocks-car.ts', ['--from', String(captureFrom), '--to', String(tip), '--blocks-only']],
  ]) {
    const result = spawnSync(process.execPath, [script, ...extra], { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (result.status !== 0) throw new Error(`${script} failed: ${result.stderr || result.stdout}`)
  }
  console.log(`[dataset] DAG/CAR under out/${CHAIN}/${RUN}`)
} finally {
  await core.stop()
}
