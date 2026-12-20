#!/usr/bin/env bun
/** Fresh, bounded BTC-side raw capture. Never alters the historical raw/DB directories.
 * Tacit rules: tacit-spec/SPEC.md §§3.1, 3.2, 3.10; carrier discovery is
 * archival only, not the dapp's validateOutpoint()/pool replay.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../../src/common/index.ts'
import { createBitcoinRpcClient, fetchVerboseBlock, fetchVerboseTx } from '../lib/infra.ts'
import { discoverCarrierEnvelopes } from '../../src/validator/envelope.ts'
import { witnessHasTacitMagicHex } from '../../src/validator/envelope.ts'
import { checkTacitCommitReveal } from '../../src/validator/bitcoin.ts'
import { canonicalRevealAtInput } from '../../src/validator/envelope.ts'
import type { BitcoinRpcClient, BitcoinTx } from '../../src/common/index.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const start = loadConfig().startHeight
const end = start + 99
const out = resolve(root, 'out/rebuild/genesis-100')
const debug = resolve(root, 'out/debug/rebuild-genesis-100')

export interface FreshCaptureIssue {
  height: number
  txid: string
  vin?: number
  check: string
  status: 'pending' | 'failed'
  reason: string
}

/** Collect only Tacit-bearing Bitcoin transactions, plus their direct parents.
 * Parent transactions are saved separately (not mislabeled as Tacit). Missing
 * parent evidence aborts the height; it never becomes a zero-filled prevout.
 */
export async function rebuildGenesisRange(
  rpc: BitcoinRpcClient,
  outputDir: string,
  debugDir: string,
  first: number,
  last: number,
): Promise<{ scannedTo: number; tacitBlocks: number; transactions: number; parentTransactions: number; issues: number }> {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first ||
      last - first > 99 || existsSync(outputDir) || existsSync(debugDir))
    throw new Error('Fresh capture requires unused output and debug paths and at most 100 heights')
  mkdirSync(dirname(outputDir), { recursive: true })
  mkdirSync(dirname(debugDir), { recursive: true })
  mkdirSync(outputDir, { recursive: false })
  mkdirSync(debugDir, { recursive: false })
  const parentDir = resolve(outputDir, 'parents')
  mkdirSync(parentDir)
  const parents = new Map<string, BitcoinTx>()
  const blocks: { height: number; hash: string; file: string; tacit_count: number }[] = []
  let transactions = 0, issueCount = 0
  for (let height = first; height <= last; height++) {
    try {
    const block = await fetchVerboseBlock(rpc, height)
    if (block.height !== height || !/^[0-9a-fA-F]{64}$/.test(block.hash) || !Array.isArray(block.tx))
      throw new Error(`Unexpected Bitcoin RPC block at ${height}`)
    const txs: BitcoinTx[] = []
    const issues: FreshCaptureIssue[] = []
    for (const [txIndex, tx] of block.tx.entries()) {
      if (!tx.vin?.some(vin => vin.txinwitness?.some(witnessHasTacitMagicHex))) continue
      const carriers = discoverCarrierEnvelopes(tx)
      if (!carriers.length) continue
      const stored: BitcoinTx = { ...tx, tx_index: txIndex, vin: tx.vin.map(v => ({ ...v })) }
      for (const [vinIndex, vin] of stored.vin.entries()) {
        if (typeof vin.txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(vin.txid) || !Number.isSafeInteger(vin.vout) || vin.vout! < 0) {
          issues.push({ height, txid: tx.txid, vin: vinIndex, check: 'previous-output', status: 'failed', reason: 'Missing or invalid previous outpoint' })
          throw new Error(`Missing or invalid previous outpoint ${height}:${tx.txid}:${vinIndex}`)
        }
        const parentId = vin.txid.toLowerCase()
        let parent = parents.get(parentId)
        if (!parent) {
          parent = await fetchVerboseTx(rpc, vin.txid)
          if (parent.txid?.toLowerCase() !== parentId || !Array.isArray(parent.vout))
            throw new Error(`RPC previous transaction mismatch ${vin.txid}`)
          parents.set(parentId, parent)
          writeFileSync(resolve(parentDir, `${parentId}.json`), JSON.stringify(parent) + '\n', { flag: 'wx' })
        }
        const prevout = parent.vout[vin.vout!]
        if (!prevout?.scriptPubKey?.hex || typeof prevout.value !== 'number')
          throw new Error(`Previous output missing ${vin.txid}:${vin.vout}`)
        vin.prevout = { value: prevout.value, scriptPubKey: prevout.scriptPubKey }
      }
      if (carriers[0]?.vin === 0 && canonicalRevealAtInput(stored, 0)) {
        const parent = parents.get(stored.vin[0].txid!.toLowerCase())!
        if (!checkTacitCommitReveal(stored, parent))
          issues.push({ height, txid: tx.txid, vin: 0, check: 'NUMS-commit', status: 'failed', reason: 'Reveal does not match spent NUMS P2TR output' })
      } else if (carriers.some(carrier => carrier.vin === 0)) {
        issues.push({ height, txid: tx.txid, vin: 0, check: 'transparent-reveal', status: 'failed',
          reason: 'Noncanonical input-zero Tacit reveal; retained for forensic review' })
      } else {
        issues.push({ height, txid: tx.txid, check: 'transparent-reveal', status: 'pending',
          reason: 'No canonical input-zero reveal; later-input pool carriers require pool replay' })
      }
      issues.push({ height, txid: tx.txid, check: 'Tacit-acceptance', status: 'pending',
        reason: 'Bitcoin inclusion, signatures, ancestry, proof verification, ordered state and applicable pool finality not established' })
      txs.push(stored)
    }
    if (issues.length) {
      writeFileSync(resolve(debugDir, `${height}-debug.json`), JSON.stringify({ height, hash: block.hash, issues }, null, 2) + '\n', { flag: 'wx' })
      issueCount += issues.length
    }
    if (txs.length) {
      const file = `${height}.json`
      writeFileSync(resolve(outputDir, file), JSON.stringify({
        height, hash: block.hash, previousblockhash: block.previousblockhash ?? null,
        time: block.time, tx_count: block.nTx ?? block.tx.length,
        tacit_count: txs.length, txs,
      }) + '\n', { flag: 'wx' })
      blocks.push({ height, hash: block.hash, file, tacit_count: txs.length })
      transactions += txs.length
    }
    // One ordered checkpoint per fully hydrated height. Never advance on RPC failure.
    writeFileSync(resolve(outputDir, 'index.json'), JSON.stringify({
      scanned_to: height, last_hash: block.hash, blocks,
      parent_transactions: parents.size,
      provenance: 'RPC verbose blocks + getrawtransaction parents; Bitcoin inclusion and Tacit acceptance not verified',
    }, null, 2) + '\n')
    } catch (error) {
      writeFileSync(resolve(debugDir, `${height}-error.json`), JSON.stringify({
        height, status: 'pending', check: 'raw-capture', reason: String(error),
        note: 'Height not checkpointed; missing evidence is not a Tacit rejection',
      }, null, 2) + '\n', { flag: 'wx' })
      throw error
    }
  }
  return { scannedTo: last, tacitBlocks: blocks.length, transactions, parentTransactions: parents.size, issues: issueCount }
}

if (import.meta.main) {
  const config = loadConfig()
  if (!config.bitcoinRpcUrl) throw new Error('BITCOIN_RPC_URL is required')
  if (!existsSync(resolve(root, 'out/archive/pre-rebuild-2026-12-02/tacit-blocks.tar.gz')) ||
      !existsSync(resolve(root, 'out/archive/pre-rebuild-2026-12-02/dag-tacit.sqlite')))
    throw new Error('Archive raw captures and back up SQLite before starting a fresh capture')
  const rpc = createBitcoinRpcClient(config.bitcoinRpcUrl, 30000)
  console.log(JSON.stringify(await rebuildGenesisRange(rpc, out, debug, start, end)))
}
