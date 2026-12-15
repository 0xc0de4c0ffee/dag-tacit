#!/usr/bin/env bun
// Check captured regtest TACIT reveals: decode C-ETCH / C-MINT payloads,
// verify aggregated range proofs, and derive asset_id. Uses the pinned spec's
// decoders/prover and our envelope parser; not full consensus acceptance.
import { readFileSync, readdirSync, globSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeTacitFrame } from '../../src/validator/envelope.ts'
import { deriveAssetId } from '../../src/validator/index.ts'
import { decodeCEtchPayload, decodeCMintPayload, decodeCXferPayload, computeKernelMsg, verifySchnorr } from '../../tacit-spec/tests/composition.mjs'
import { bpRangeAggVerify, bytesToPoint, pointToBytes } from '../../tacit-spec/tests/bulletproofs.mjs'
import { makeBtcWallet } from '../../tacit-spec/dapp/bitcoin-taproot-wallet.js'
import { verifyCapturedBlock } from '../../src/validator/index.ts'
import { verifyCarrierBinding, verifyCarrierSignature } from './reveal.mjs'
import { decodeArchiveCar } from '../../src/validator/index.ts'
import { projectTacitRecords } from '../../src/validator/index.ts'

const runDir = process.argv[2]
if (!runDir) throw new Error('Usage: bun scripts/testnet/verify-etch.mjs out/regtest/<run>')
const blockDir = resolve(runDir, 'bitcoin-blocks')
const heights = readdirSync(blockDir).filter(f => /^\d+\.json$/.test(f))
  .map(f => Number(f.split('.')[0])).sort((a, b) => a - b)
if (!heights.length) throw new Error('No captured blocks')

const expectedKinds = ['etch', ...(process.env.LOCAL_MINT === '0' ? [] : ['mint']), ...(process.env.LOCAL_XFER === '0' ? [] : ['xfer'])]
const priv = Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? 4 : 0)
const { prims } = makeBtcWallet({
  priv, hrp: 'bcrt',
  fetchUtxos: async () => { throw new Error('unused') },
  broadcastTx: async () => { throw new Error('unused') },
  fetchFeeRate: async () => 1,
})
const blocks = heights.map(height => {
  const block = JSON.parse(readFileSync(resolve(blockDir, `${height}.json`), 'utf8'))
  if (block.height !== height) throw new Error(`capture height mismatch at ${height}`)
  return block
})
const txMap = new Map(blocks.flatMap(block => block.tx.map(tx => [tx.txid, tx])))
const observed = []
let etchTxid, etchCommitment, etchAsset
let checked = 0
let previousHash
for (const block of blocks) {
  const height = block.height
  previousHash = verifyCapturedBlock(block, previousHash, 'regtest').hash
  for (const tx of block.tx) {
    for (let vin = 0; vin < tx.vin.length; vin++) {
      const witnessHex = tx.vin[vin].txinwitness?.[1]
      if (!witnessHex || !/5441434954/i.test(witnessHex)) continue
      const frame = decodeTacitFrame(Uint8Array.from(Buffer.from(witnessHex, 'hex')))
      if (!frame.ok) throw new Error(`envelope: ${frame.error}`)
      const etch = decodeCEtchPayload(frame.payload)
      const mint = etch ? null : decodeCMintPayload(frame.payload)
      const xfer = etch || mint ? null : decodeCXferPayload(frame.payload)
      if (!etch && !mint && !xfer) throw new Error(`height ${height}: framed payload is neither C-ETCH, C-MINT nor C-XFER`)
      verifyCarrierBinding(prims, txMap, tx, vin)
      verifyCarrierSignature(prims, txMap, tx, vin)
      if ((etch ? 'etch' : mint ? 'mint' : 'xfer') !== expectedKinds[checked]) throw new Error('unexpected operation order')
      observed.push({ height, txid: tx.txid, vin, kind: etch ? 'etch' : mint ? 'mint' : 'transfer' })
      if (!tx.vout[0]) throw new Error('missing note output')
      if (xfer) {
        const inputs = tx.vin.slice(1).map(({txid, vout}) => ({txid, vout}))
        if (vin !== 0 || inputs.length !== 1 || inputs[0].txid !== etchTxid || inputs[0].vout !== 0 ||
            !etchAsset.equals(xfer.assetId) || xfer.outputs.length !== 2 || !tx.vout[1])
          throw new Error('transfer asset spend or outputs mismatch')
        const commits = xfer.outputs.map(o => o.commitment)
        const excess = bytesToPoint(commits[0]).add(bytesToPoint(commits[1])).add(bytesToPoint(etchCommitment).negate())
        if (!verifySchnorr(xfer.kernelSig, computeKernelMsg(etchAsset, inputs, commits), pointToBytes(excess).slice(1)))
          throw new Error('invalid transfer kernel')
        const proof = bpRangeAggVerify(xfer.outputs.map(o => bytesToPoint(o.commitment)), xfer.rangeproof)
        if (!proof) throw new Error('invalid transfer range proof')
        console.log(JSON.stringify({
          height, kind: 'C-XFER', txid: tx.txid, vout: 0,
          assetId: Buffer.from(xfer.assetId).toString('hex'),
          outputs: xfer.outputs.length, kernelSigBytes: xfer.kernelSig.length,
          rangeProofValid: proof,
        }))
        checked++
        continue
      }
      const proof = bpRangeAggVerify([bytesToPoint((etch || mint).commitment)], (etch || mint).rangeproof)
      if (!proof) throw new Error(`invalid range proof ${tx.txid}`)
      if (etch) {
        etchTxid = tx.txid
        etchCommitment = etch.commitment
        etchAsset = Buffer.from(deriveAssetId(tx.txid, 0))
        const assetId = Buffer.from(deriveAssetId(tx.txid, 0)).toString('hex')
        console.log(JSON.stringify({
          height, kind: 'C-ETCH', txid: tx.txid, vout: 0, ticker: etch.ticker,
          decimals: etch.decimals, mintAuthority: Buffer.from(etch.mintAuthority).toString('hex'),
          rangeProofValid: proof, assetId,
        }))
      } else {
        if (!etchAsset.equals(mint.assetId) || etchTxid !== Buffer.from(mint.etchTxid).toString('hex'))
          throw new Error('mint does not match captured etch')
        console.log(JSON.stringify({
          height, kind: 'C-MINT', txid: tx.txid, vout: 0,
          assetId: Buffer.from(mint.assetId).toString('hex'),
          etchTxid: Buffer.from(mint.etchTxid).toString('hex'),
          assetMatchesEtch: true,
          rangeProofValid: proof,
        }))
      }
      checked++
    }
  }
}
if (checked !== expectedKinds.length) throw new Error(`missing expected ${expectedKinds[checked]}`)
const carFiles = [...globSync(resolve(runDir, 'car/blocks/**/*.car'))].sort()
if (carFiles.length !== observed.length) throw new Error('missing or extra per-block CAR')
const projected = []
for (const file of carFiles) {
  const archive = await decodeArchiveCar(readFileSync(file))
  projected.push(...projectTacitRecords(archive).map(record => ({
    height: record.height, txid: record.txid, vin: record.vin, kind: record.operation?.kind,
  })))
}
projected.sort((a, b) => a.height - b.height || a.vin - b.vin)
if (JSON.stringify(projected) !== JSON.stringify(observed))
  throw new Error('CAR projection differs from captured Tacit observations')
console.log(JSON.stringify({ carBlocks: carFiles.length, verifiedOperations: checked, carProjectionMatched: true }))
