#!/usr/bin/env bun
/**
 * Consistency check across a directory of Bitcoin Core verbosity-3 block JSON files.
 * Normalizes missing tx_index like captureFullBlocks, validates source fields, processes
 * every block through the indexer, round-trips its Block CAR through strict archive
 * decode/encode, and runs TacitValidator.verifyBlockCar.
 *
 * Usage: bun scripts/blocks/verify-raw-consistency.ts [dir] [--pow]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CID } from 'multiformats/cid'
import {
  TacitValidator, validateRpcBlock, validateStrictSourceBlock, verifyBlockHeaderPow,
  buildBlockCarFile, decodeArchiveCar, encodeArchiveCar, processBlock, bytesToHex,
  type BitcoinBlock,
} from '../../src/index.ts'

const args = process.argv.slice(2)
const dir = resolve(args.find(arg => !arg.startsWith('--')) ?? 'out/mainnet-1000')
const checkPow = args.includes('--pow')
if (!existsSync(dir)) throw new Error(`Block directory not found: ${dir}`)
const files = readdirSync(dir).filter(name => /^block-\d+\.json$/.test(name))
  .sort((a, b) => Number(a.slice(6, -5)) - Number(b.slice(6, -5)))
if (files.length === 0) throw new Error(`No block-<height>.json files in ${dir}`)

const validator = new TacitValidator()
const errors: string[] = []
let tacitBlocks = 0
let tacitTxs = 0
let totalTxs = 0
let totalCarBytes = 0
let totalIpldBlocks = 0
let prevTacitCid: CID | null = null
let prevTacitHeight: number | null = null
let prevHeight: number | null = null
let prevHash: string | null = null
const started = Date.now()

for (let i = 0; i < files.length; i++) {
  const file = files[i]!
  const height = Number(file.slice(6, -5))
  const block = JSON.parse(readFileSync(resolve(dir, file), 'utf8')) as BitcoinBlock
  const fail = (message: string): void => { errors.push(`#${height}: ${message}`) }
  try {
    validateRpcBlock(block, height)
    if (prevHeight !== null && height !== prevHeight + 1) fail(`non-contiguous height after #${prevHeight}`)
    if (prevHash !== null && height > 0 && block.previousblockhash?.toLowerCase() !== prevHash) {
      fail(`parent hash mismatch ${block.previousblockhash} !== ${prevHash}`)
    }
    if (checkPow) verifyBlockHeaderPow(block, { network: 'mainnet' })
    // Capture normalizes tx_index to the Bitcoin block order before strict validation.
    block.tx = block.tx.map((tx, index) => {
      if (tx.tx_index === undefined) return { ...tx, tx_index: index }
      if (tx.tx_index !== index) fail(`tx[${index}] has tx_index ${tx.tx_index}`)
      return tx
    })
    validateStrictSourceBlock(block)
    totalTxs += block.tx.length

    const processed = processBlock(block, tacitBlocks, prevTacitCid, {
      allBlockTxids: block.tx.map(tx => tx.txid),
    })
    if (processed) {
      const car = buildBlockCarFile(processed)
      const decoded = await decodeArchiveCar(car)
      if (!decoded.cid.equals(processed.blockCid)) fail('decoded root CID mismatch')
      if ((decoded.node.parent?.toString() ?? null) !== (prevTacitCid?.toString() ?? null)) fail('decoded parent CID mismatch')
      if (decoded.node.height !== height) fail('decoded height mismatch')
      if (decoded.txs.length !== processed.tacitTxCount) fail('decoded tx count mismatch')
      if (decoded.txs.some((tx, idx) => tx.node.index <= (idx > 0 ? decoded.txs[idx - 1]!.node.index : -1))) {
        fail('non-increasing tx.index')
      }
      const reencoded = encodeArchiveCar(decoded)
      if (reencoded.length !== car.length || reencoded.some((byte, idx) => byte !== car[idx])) {
        fail('encodeArchiveCar differs from buildBlockCarFile bytes')
      }
      const verified = validator.verifyBlockCar(car, { verifyHeaderHash: true, verifyPow: true, network: 'mainnet' })
      if (!verified.ok) fail(`verifyBlockCar failed: ${verified.errors.join('; ')}`)
      if (verified.verifiedTxs !== processed.tacitTxCount) fail('verifyBlockCar verifiedTxs mismatch')
      const inspected = await validator.inspectCar(car)
      if (inspected.manifest.blockCid !== processed.blockCid.toString()) fail('manifest blockCid mismatch')
      if (inspected.manifest.txs.length !== processed.tacitTxCount) fail('manifest tx count mismatch')
      const uniqueWitness = new Set<string>()
      for (const tx of decoded.txs) {
        for (const vin of tx.node.vin) {
          for (const item of vin.witness) {
            const c = CID.asCID(item)
            if (c) uniqueWitness.add(c.toString())
          }
        }
      }
      const expectedIpldBlocks = 1 + processed.tacitTxCount + uniqueWitness.size
      if (inspected.manifest.ipldBlockCount !== expectedIpldBlocks) fail('manifest ipldBlockCount mismatch')
      if (decoded.txs.some(tx => bytesToHex(tx.node.txid) === '')) fail('empty txid')
      tacitBlocks++
      tacitTxs += processed.tacitTxCount
      totalCarBytes += car.length
      totalIpldBlocks += inspected.manifest.ipldBlockCount
      prevTacitCid = processed.blockCid
      prevTacitHeight = height
    }
    if (prevTacitHeight !== null && height < prevTacitHeight) fail('non-increasing height')
    prevHash = block.hash.toLowerCase()
    prevHeight = height
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    prevHash = block.hash?.toLowerCase() ?? prevHash
    prevHeight = height
  }
  if ((i + 1) % 100 === 0) {
    console.log(`[verify] ${i + 1}/${files.length} blocks | tacit=${tacitBlocks}/${tacitTxs} | errors=${errors.length} | ${((Date.now() - started) / 1000).toFixed(1)}s`)
  }
}

console.log(JSON.stringify({
  dir,
  files: files.length,
  from: Number(files[0]!.slice(6, -5)),
  to: Number(files[files.length - 1]!.slice(6, -5)),
  totalTxs,
  tacitBlocks,
  tacitTxs,
  ipldBlocks: totalIpldBlocks,
  carBytes: totalCarBytes,
  elapsedMs: Date.now() - started,
  errorCount: errors.length,
  errors: errors.slice(0, 100),
}, null, 2))
if (errors.length > 0) process.exit(1)
