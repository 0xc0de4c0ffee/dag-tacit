#!/usr/bin/env bun
// Verify a captured regtest dataset: manifest/block counts, decoded
// TACIT reveals, range proofs, and kernel signature
// and commitment balance. Not full consensus acceptance.
import { readFileSync, readdirSync, globSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeTacitFrame } from '../../src/validator/envelope.ts'
import { decodeCEtchPayload, decodeCMintPayload, decodeCXferPayload, assetIdFor, computeKernelMsg, verifySchnorr } from '../../tacit-spec/tests/composition.mjs'
import { bpRangeAggVerify, bytesToPoint, pedersenCommit, pointToBytes, modN, G } from '../../tacit-spec/tests/bulletproofs.mjs'
import { makeBtcWallet } from '../../tacit-spec/dapp/bitcoin-taproot-wallet.js'

import { verifyCarrierBinding, verifyCarrierSignature } from './reveal.mjs'
import { verifyCapturedBlock } from '../../src/validator/index.ts'
import { decodeArchiveCar } from '../../src/validator/index.ts'
import { projectTacitRecords } from '../../src/validator/index.ts'

const PRIV = Uint8Array.from(Array(32).fill(0).map((_, i) => (i === 31 ? 4 : 0)))
const { prims } = makeBtcWallet({
  priv: PRIV, hrp: 'bcrt',
  fetchUtxos: async () => { throw new Error('unused') },
  broadcastTx: async () => { throw new Error('unused') },
  fetchFeeRate: async () => 1,
})

const runDir = process.argv[2]
if (!runDir) throw new Error('Usage: bun scripts/testnet/verify-dataset.mjs out/regtest/<run>')
const blockDir = resolve(runDir, 'bitcoin-blocks')
const manifest = JSON.parse(readFileSync(resolve(blockDir, 'manifest.json'), 'utf8'))
const heights = readdirSync(blockDir).filter(f => /^\d+\.json$/.test(f)).map(f => Number(f.split('.')[0]))
heights.sort((a, b) => a - b)
if (!Number.isSafeInteger(manifest.first) || !Number.isSafeInteger(manifest.last) ||
    heights.length !== manifest.last - manifest.first + 1 ||
    heights.some((height, i) => height !== manifest.first + i) ||
    heights.length !== manifest.hashes.length)
  throw new Error('captured height range does not match manifest')

const reveals = []
const txMap = new Map()
let previousHash
for (const [i, height] of heights.entries()) {
  const block = JSON.parse(readFileSync(resolve(blockDir, `${height}.json`), 'utf8'))
  if (block.height !== height || block.hash.toLowerCase() !== manifest.hashes[i])
    throw new Error(`captured block identity mismatch at ${height}`)
  previousHash = verifyCapturedBlock(block, previousHash, 'regtest').hash
  for (const tx of block.tx) {
    txMap.set(tx.txid, tx)
    for (let vin = 0; vin < tx.vin.length; vin++) {
      const witnessHex = tx.vin[vin].txinwitness?.[1]
      if (!witnessHex || !/5441434954/i.test(witnessHex)) continue
      const frame = decodeTacitFrame(Uint8Array.from(Buffer.from(witnessHex, 'hex')))
      if (!frame.ok) throw new Error(`height ${height}: ${frame.error}`)
      const etch = decodeCEtchPayload(frame.payload)
      const mint = etch ? null : decodeCMintPayload(frame.payload)
      const xfer = etch || mint ? null : decodeCXferPayload(frame.payload)
      if (!etch && !mint && !xfer) throw new Error(`height ${height}: undecodable TACIT payload`)
      reveals.push({ height, txid: tx.txid, tx, vin, etch, mint, xfer })
    }
  }
}
if (!reveals.length) throw new Error('No TACIT reveals found')

// This producer emits exactly one full-amount note per reveal, in spend order.
const openings = JSON.parse(readFileSync(resolve(runDir, 'openings.json'), 'utf8'))
if (!Array.isArray(openings) || openings.length !== reveals.length) throw new Error('opening count mismatch')
const byKey = new Map(openings.map(o => [`${o.txid}:${o.vout}`, o]))
let previous
let assetId
let kernelOk = 0
for (const r of reveals) {
  const key = `${r.txid}:0`
  const o = byKey.get(key)
  if (!byKey.delete(key) || o.vout !== 0 || !r.tx.vout[0]) throw new Error(`missing output/opening ${key}`)
  const expected = pedersenCommit(BigInt(o.amount), BigInt(o.blinding))
  if (!previous) {
    if (!r.etch || o.kind !== 'etch') throw new Error('expected initial etch')
    assetId = assetIdFor(r.txid, 0)
    if (o.assetId !== Buffer.from(assetId).toString('hex') || !expected.equals(bytesToPoint(r.etch.commitment)))
      throw new Error(`etch opening mismatch ${key}`)
  } else {
    if (!r.xfer || o.kind !== 'xfer' || r.xfer.outputs.length !== 1 || !Buffer.from(assetId).equals(r.xfer.assetId))
      throw new Error(`unexpected transfer ${key}`)
    const inputs = r.tx.vin.slice(1).map(({txid, vout}) => ({txid, vout}))
    if (r.vin !== 0 || inputs.length !== 1 || inputs[0].txid !== previous.txid || inputs[0].vout !== 0 ||
        o.input?.txid !== inputs[0].txid || o.input?.vout !== inputs[0].vout)
      throw new Error(`missing or mismatched captured asset spend ${key}`)
    const commitment = r.xfer.outputs[0].commitment
    if (BigInt(previous.amount) !== BigInt(o.amount) || !expected.equals(bytesToPoint(commitment)))
      throw new Error(`transfer opening mismatch ${key}`)
    const msg = computeKernelMsg(assetId, inputs, [commitment])
    const pub = G.multiply(modN(BigInt(o.blinding) - BigInt(previous.blinding)))
    if (!verifySchnorr(r.xfer.kernelSig, msg, pointToBytes(pub).slice(1))) throw new Error(`invalid kernel ${key}`)
    kernelOk++
  }
  previous = o
}
if (byKey.size) throw new Error('unrelated openings')

const carFiles = [...globSync(resolve(runDir, 'car/blocks/**/*.car'))].sort()
if (carFiles.length !== heights.length) throw new Error('missing or extra per-block CAR')
const projected = []
for (const file of carFiles) {
  const block = await decodeArchiveCar(readFileSync(file))
  projected.push(...projectTacitRecords(block).map(record => ({
    height: record.height, txid: record.txid, vin: record.vin, kind: record.operation?.kind,
  })))
}
const observed = reveals.map(r => ({
  height: r.height, txid: r.txid, vin: r.vin, kind: r.etch ? 'etch' : r.mint ? 'mint' : 'transfer',
}))
projected.sort((a, b) => a.height - b.height || a.vin - b.vin)
if (JSON.stringify(projected) !== JSON.stringify(observed))
  throw new Error('CAR projection differs from captured Tacit observations')

let proofOk = 0
for (const r of reveals) {
  const ok = r.etch ? bpRangeAggVerify([bytesToPoint(r.etch.commitment)], r.etch.rangeproof)
    : r.mint ? bpRangeAggVerify([bytesToPoint(r.mint.commitment)], r.mint.rangeproof)
      : bpRangeAggVerify(r.xfer.outputs.map(o => bytesToPoint(o.commitment)), r.xfer.rangeproof)
  if (!ok) throw new Error(`invalid range proof at ${r.height} ${r.txid}`)
  proofOk++
}

let taprootOk = 0
for (const r of reveals) {
  verifyCarrierBinding(prims, txMap, r.tx, r.vin)
  verifyCarrierSignature(prims, txMap, r.tx, r.vin)
  taprootOk++
}

const counts = reveals.reduce((a, r) => {
  const k = r.etch ? 'etch' : r.mint ? 'mint' : 'xfer'
  a[k] = (a[k] || 0) + 1
  return a
}, {})
console.log(JSON.stringify({
  blocks: manifest.hashes.length, reveals: reveals.length, counts,
  rangeProofsValid: proofOk, taprootBindingsValid: taprootOk,
  kernelSignaturesValid: kernelOk,
  openings: true,
}, null, 2))
