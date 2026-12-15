#!/usr/bin/env bun
// Local-testnet TACIT flow producer. Kept out of src/, never run on mainnet.
//
// It uses the pinned spec's own Taproot primitives, blinding/keystream
// derivation, payload encoders, and aggregated Bulletproof prover to build
// REAL signed commit/reveal pairs on a disposable local testnet (regtest):
//   C-ETCH (always) -> C-MINT (unless LOCAL_MINT=0)
// then captures the full blocks and builds our DAG/CAR.
//
// Envelope recognition, payload decoding and proof validity are still not
// consensus acceptance; ordered state/UTXO validation lives in later layers.
//
// Chain choice: local testnet uses `regtest` because Bitcoin Core here will not
// mine `signet` blocks (generatetoaddress is a no-op on signet). Public signet
// is a different network with real mining; use the same capture/DAG/CAR path
// against its RPC instead of this producer.
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startLocalTestnet } from './core.mjs'
import { makeBtcWallet } from '../../tacit-spec/dapp/bitcoin-taproot-wallet.js'
import * as cx from '../../tacit-spec/tests/composition.mjs'
import { bpRangeAggProve, pointToBytes, modN, bigintToBytes32 } from '../../tacit-spec/tests/bulletproofs.mjs'
import { captureFullBlocks } from '../blocks/full-capture.ts'

import { producerRoot, signedReveal } from './reveal.mjs'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const CHAIN = process.env.LOCAL_CHAIN || 'regtest'
if (CHAIN !== 'regtest')
  throw new Error('This mining producer requires LOCAL_CHAIN=regtest')
const RUN = process.env.LOCAL_RUN || `etch-${CHAIN}-2026-12-08`
const RUN_DIR = producerRoot(ROOT, CHAIN, RUN)
const WANT_MINT = process.env.LOCAL_MINT !== '0'
const WANT_XFER = process.env.LOCAL_XFER !== '0'
const WRITE_DAG = process.env.LOCAL_DAG !== '0'
// Deterministic scalar 4 is a regtest test key. Never use on mainnet.
const PRIV = Uint8Array.from(Array(32).fill(0).map((_, i) => (i === 31 ? 4 : 0)))
const DUST = 546
const HRP = 'bcrt'
const sats = btc => Math.round(btc * 1e8)
const anchorFor = (txid, vout) => {
  const b = new Uint8Array(36)
  b.set(Uint8Array.from(Buffer.from(txid, 'hex')).reverse(), 0)
  new DataView(b.buffer).setUint32(32, vout, true)
  return b
}

const core = await startLocalTestnet(RUN_DIR, { chain: CHAIN })
const cli = (method, ...params) => core.cli(method, ...params)
try {
  const wallet = makeBtcWallet({
    priv: PRIV,
    hrp: HRP,
    fetchUtxos: async addr => {
      const scan = JSON.parse(await cli('scantxoutset', 'start', `["addr(${addr})"]`))
      const spendable = []
      for (const u of scan.unspents) {
        // Coinbase outputs need 100 confirmations before they can be spent.
        const out = JSON.parse(await cli('gettxout', u.txid, String(u.vout)))
        if (out && Number(out.confirmations) >= 100)
          spendable.push({
            txid: u.txid, vout: u.vout, value: sats(u.amount),
            scriptpubkey: String(u.scriptPubKey).toLowerCase(),
          })
      }
      return spendable
    },
    broadcastTx: async hex => cli('sendrawtransaction', hex),
    fetchFeeRate: async () => 1,
  })
  const { prims } = wallet
  const address = wallet.wallet.address()
  console.log(`[chain] ${CHAIN} funded address ${address}`)
  const mined = JSON.parse(await cli('generatetoaddress', 102, address))
  if (mined.length !== 102)
    throw new Error(`Chain ${CHAIN} did not mine blocks (got ${mined.length}); a signet chain needs an external signer`)

  const pick = async (minValue, used) => {
    const utxos = await prims.getUtxos(wallet.wallet.address())
    const u = utxos.find(x => x.value >= minValue && !used.has(`${x.txid}:${x.vout}`))
    if (!u) throw new Error(`No spendable UTXO >= ${minValue} sats`)
    used.add(`${u.txid}:${u.vout}`)
    return u
  }
  const used = new Set()

  // Build, broadcast and mine a commitment plus Taproot script-path reveal.
  const commitReveal = async (payload, picked, label, assetInput) => {
    const envelopeScript = prims.encodeEnvelopeScript(wallet.wallet.xonly(), payload)
    const leaf = prims.tapLeafHash(envelopeScript)
    const { Q_xonly, parity } = prims.tweakedOutputKey(prims.TAP_NUMS, leaf)
    const commitSpk = prims.p2trScript(Q_xonly)
    const changeSpk = prims.p2wpkhScript(wallet.wallet.pub)
    const controlBlock = prims.controlBlock(prims.TAP_NUMS, parity)
    const commitFee = 500
    const commitValue = DUST + 500
    const total = picked.reduce((sum, u) => sum + u.value, 0)
    const change = total - commitValue - commitFee
    if (change < DUST) throw new Error(`Insufficient sats for ${label} commit`)
    const commitTx = {
      version: 2, locktime: 0,
      inputs: picked.map(u => ({ txid: u.txid, vout: u.vout, sequence: 0xfffffffd, witness: [] })),
      outputs: [{ value: commitValue, script: commitSpk }, { value: change, script: changeSpk }],
    }
    prims.signCommitInputs(commitTx, picked, changeSpk)
    const commitHex = prims.bytesToHex(prims.serializeTx(commitTx))
    const commitTxid = prims.txid(commitTx)
    await prims.broadcastWithRetry(commitHex)
    await cli('generatetoaddress', 1, address)

    const revealTx = signedReveal(prims, commitTxid, commitValue, commitSpk, changeSpk, DUST,
      envelopeScript, controlBlock, assetInput, assetInput ? 2 : 1)
    const revealHex = prims.bytesToHex(prims.serializeTx(revealTx))
    const revealTxid = prims.txid(revealTx)
    await prims.broadcastWithRetry(revealHex)
    await cli('generatetoaddress', 1, address)
    return { commitTxid, revealTxid }
  }

  const captureFrom = Number(await cli('getblockcount')) + 1
  const etchCommitValue = DUST + 500
  const etchInput = await pick(etchCommitValue + 500 + DUST, used)
  const etchAnchor = anchorFor(etchInput.txid, etchInput.vout)
  const supply = 1000n
  const etchBlinding = cx.deriveEtchBlinding(PRIV, etchAnchor)
  const etchAmount = cx.encryptAmount(supply, cx.deriveEtchAmountKeystream(PRIV, etchAnchor))
  const { proof: etchProof, commitments: etchCommits } = bpRangeAggProve([supply], [etchBlinding])
  const etchPayload = cx.encodeCEtchPayload({
    ticker: 'tTST', decimals: 8, commitment: pointToBytes(etchCommits[0]),
    rangeproof: etchProof, encryptedAmount: etchAmount, mintAuthority: wallet.wallet.xonly(),
  })
  if (!cx.decodeCEtchPayload(etchPayload)) throw new Error('Spec C-ETCH encoder produced an undecodable payload')
  const etch = await commitReveal(etchPayload, [etchInput], 'C-ETCH')
  const assetId = cx.assetIdFor(etch.revealTxid, 0)
  console.log(`[chain] C-ETCH commit ${etch.commitTxid} reveal ${etch.revealTxid} ticker=tTST supply=${supply} asset=${Buffer.from(assetId).toString('hex')}`)

  if (WANT_MINT) {
    const mintAmount = 500n
    const mintInput = await pick(DUST + 500 + 500 + DUST, used)
    const mintAnchor = anchorFor(mintInput.txid, mintInput.vout)
    const mintBlinding = cx.deriveMintBlinding(PRIV, mintAnchor)
    const mintEnc = cx.encryptAmount(mintAmount, cx.deriveMintAmountKeystream(PRIV, mintAnchor))
    const { proof: mintProof, commitments: mintCommits } = bpRangeAggProve([mintAmount], [mintBlinding])
    const mintCommitment = pointToBytes(mintCommits[0])
    const issuerSig = cx.signSchnorr(cx.computeMintMsg(assetId, mintAnchor, mintCommitment, mintEnc), PRIV)
    const mintPayload = cx.encodeCMintPayload({
      assetId, etchTxid: Uint8Array.from(Buffer.from(etch.revealTxid, 'hex')),
      commitment: mintCommitment, encryptedAmount: mintEnc, rangeproof: mintProof, issuerSig,
    })
    if (!cx.decodeCMintPayload(mintPayload)) throw new Error('Spec C-MINT encoder produced an undecodable payload')
    const mint = await commitReveal(mintPayload, [mintInput], 'C-MINT')
    console.log(`[chain] C-MINT commit ${mint.commitTxid} reveal ${mint.revealTxid} amount=${mintAmount}`)
  }

  if (WANT_XFER) {
    // Self-send 300 of the 1000-unit etch note, 700 change. The reveal carries
    // a T_CXFER payload; vin[1] spends the etch note.
    const sendAmount = 300n
    const changeAmount = 700n
    const xferInput = await pick(DUST + 500 + 500 + DUST, used)
    const xferAnchor = anchorFor(xferInput.txid, xferInput.vout)
    const recipBlinding = cx.deriveBlinding(PRIV, wallet.wallet.pub, xferAnchor, 0)
    const changeBlinding = cx.deriveChangeBlinding(PRIV, xferAnchor, 1)
    const { proof: xferProof, commitments: xferCommits } =
      bpRangeAggProve([sendAmount, changeAmount], [recipBlinding, changeBlinding])
    const objs = xferCommits.map(pointToBytes)
    const excess = modN(modN(recipBlinding + changeBlinding) - etchBlinding)
    const inputOutpoints = [{ txid: etch.revealTxid, vout: 0 }]
    const kernelSig = cx.signSchnorr(cx.computeKernelMsg(assetId, inputOutpoints, objs), bigintToBytes32(excess))
    const xferPayload = cx.encodeCXferPayload({
      assetId, kernelSig,
      outputs: [
        { commitment: objs[0], encryptedAmount: cx.encryptAmount(sendAmount, cx.deriveAmountKeystreamECDH(PRIV, wallet.wallet.pub, xferAnchor, 0)) },
        { commitment: objs[1], encryptedAmount: cx.encryptAmount(changeAmount, cx.deriveAmountKeystreamSelf(PRIV, xferAnchor, 1)) },
      ],
      rangeproof: xferProof,
    })
    if (!cx.decodeCXferPayload(xferPayload)) throw new Error('Spec C-XFER encoder produced an undecodable payload')
    const xfer = await commitReveal(xferPayload, [xferInput], 'C-XFER', inputOutpoints[0])
    console.log(`[chain] C-XFER commit ${xfer.commitTxid} reveal ${xfer.revealTxid} send=${sendAmount} change=${changeAmount}`)
  }

  const tip = Number(await cli('getblockcount'))
  const manifest = await captureFullBlocks(core.rpc, RUN_DIR, CHAIN, captureFrom, tip)
  console.log(`[chain] captured ${manifest.hashes.length} full blocks (${captureFrom}..${tip})`)

  if (WRITE_DAG) {
    const credential = await core.cookie()
    const env = {
      ...process.env,
      BITCOIN_NETWORK: CHAIN,
      START_HEIGHT: String(captureFrom),
      BITCOIN_RPC_URL: `http://${credential}@127.0.0.1:${core.rpcPort}`,
      DAG_TACIT_OUT: `out/${CHAIN}/${RUN}`,
    }
    for (const [script, extra] of [
      ['scripts/blocks/blocks-fetch.ts', ['--from', String(captureFrom), '--to', String(tip)]],
      ['scripts/blocks/blocks-dag.ts', ['--from', String(captureFrom), '--to', String(tip), '--strict-source', '--force', '--no-debug']],
      ['scripts/blocks/blocks-car.ts', ['--from', String(captureFrom), '--to', String(tip), '--blocks-only']],
    ]) {
      const result = spawnSync(process.execPath, [script, ...extra], { cwd: ROOT, env, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`${script} failed: ${result.stderr || result.stdout}`)
    }
    console.log(`[chain] DAG/CAR under out/${CHAIN}/${RUN}`)
  }
} finally {
  await core.stop()
}
